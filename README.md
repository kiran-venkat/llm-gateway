# LLM Gateway

A production-grade API gateway that sits between your applications and LLM providers — OpenAI, Anthropic, and Gemini. It provides a single OpenAI-compatible endpoint with auth, tenant isolation, sliding-window rate limiting, exact-match response caching, cost tracking, and a React dashboard, all without the vendor lock-in of managed solutions like LiteLLM Cloud, Portkey, or Helicone. You own the infrastructure, the data, and the routing logic.

## Live demo

Link: TBD

Free hosting: the API is kept awake from about 07:30 to 23:30 IST; outside those hours it sleeps when idle and the first request takes about a minute.

"Try the live demo" gives you your own throwaway tenant (after a Cloudflare bot check): a 30-minute API key, 10 prepaid credits and Gemini's free tier as the model, at 5 requests a minute and at most 512 output tokens per request. Watch the credits drain; when the wallet is empty the gateway refuses the call with 402 before it reaches the model. Demo tenants are deleted after 24 hours. The demo runs on Gemini's free tier, so don't enter personal details.

## Deployment

The gateway was previously deployed on AWS (Elastic Beanstalk on Docker, RDS PostgreSQL 16, ElastiCache Redis 7, S3 for the dashboard). That deployment has been retired and its account deleted. The public demo now runs on free tiers: the API on Render (Docker), Redis on Render Key Value, Postgres on Neon and the dashboard on Vercel; see [docs/deploy.md](docs/deploy.md). For local work, see "Billing dev environment" below for a reproducible setup with the offline mock provider.

## Architecture

```
Client
  │
  ├─ RequestIdMiddleware  (stamps X-Request-Id on every request — including 401s)
  ├─ AuthGuard            (hash → Redis → DB; O(1) hot path via Redis cache)
  ├─ RateLimitGuard       (sliding window RPM + TPM via Lua script; budget check)
  ├─ CacheInterceptor     (SHA-256 cache key; serves Redis hit before routing)
  │
  └─ RouterService        (5-step waterfall: header → tag → model prefix → rules → fallback)
       │
       └─ AdapterRegistry → Provider API  (OpenAI / Anthropic / Gemini)
            │
            └─ StreamService  (SSE proxy — writes chunks as they arrive, never buffers)
                 │
                 └─ res.end() ──► Client receives complete response
                      │
                      └─ BullMQ (fire-and-forget)
                           └─ UsageJob: cost calc → requests table → usage_daily → budget check
```

Non-streaming path returns JSON. Streaming path writes `data: <chunk>\n\n` SSE frames. Both paths share the same auth, rate-limit, cache, and async tail.

## Quick Start

### Prerequisites

- Node.js 18+
- Docker + Docker Compose

### Setup

```bash
git clone <repo>
cd llm-gateway
cp .env.example .env
# Edit .env: set ENCRYPTION_KEY (see below) and add at least one provider key later via API
```

Generate an encryption key (required — provider API keys are AES-256-GCM encrypted at rest):

```bash
openssl rand -hex 32
# paste the output as ENCRYPTION_KEY in .env
```

```bash
# Start PostgreSQL (port 5433) and Redis
docker-compose -f docker-compose.local.yml up postgres redis -d

npm install
npx prisma migrate dev --name init
npx ts-node scripts/seed-dev.ts   # seeds model pricing + a dev tenant

npm run start:dev
# API running at http://localhost:3000
# Swagger UI at  http://localhost:3000/api/docs
```

### Dashboard

```bash
cd dashboard
npm install
cp .env.example .env          # VITE_API_URL=http://localhost:3000
npm run dev
# Open http://localhost:5173
```

## API Reference

Interactive Swagger UI: **http://localhost:3000/api/docs**

All endpoints except `/health` require `Authorization: Bearer <gateway-key>`.

### Core endpoints

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/v1/chat/completions` | OpenAI-compatible chat completion (streaming + non-streaming) |
| `POST` | `/api/v1/providers` | Add/update a provider config with encrypted API key |
| `GET` | `/api/v1/providers/status` | Live latency probe per provider |
| `POST` | `/api/v1/keys` | Create a tenant API key (raw value shown once) |
| `GET` | `/api/v1/analytics/usage` | Token usage time series |
| `GET` | `/api/v1/analytics/cost` | Cost breakdown by provider |
| `GET` | `/api/v1/analytics/requests` | Paginated request log with filters |
| `GET` | `/api/v1/analytics/cache` | Cache hit rate and cost savings |
| `POST` | `/mcp` | MCP server (see [MCP server](#mcp-server)) |

### Postman

Import `postman-collection.json` into Postman, then set the `api_key` collection variable to your gateway key. The `base_url` variable defaults to `http://localhost:3000`.

## MCP server

The gateway is also a [Model Context Protocol](https://modelcontextprotocol.io) server, so Claude Code, Claude Desktop or any MCP client can ask about **one tenant's** usage, cost, budget and routing, and (with permission) change its monthly budget. Design: [ADR-007](docs/decisions/ADR-007-mcp-server.md); contract: [docs/plans/mcp.md](docs/plans/mcp.md).

- Endpoint: `POST /mcp`, stateless Streamable HTTP (JSON responses, no session). `GET`/`DELETE /mcp` return 405.
- Auth: `Authorization: Bearer <tenant API key>` (same keys and `AuthGuard` as the proxy; 401 otherwise). The tenant comes only from the key: no tool takes a tenant id, and input schemas are strict.
- Limit: 60 JSON-RPC messages a minute per API key (a batch of n counts n; batches hold at most 10 messages, larger ones get HTTP 400). Over the limit, a `tools/call` gets a `rate_limited` tool error, up to twice the limit; beyond that, and for anything else, the request gets HTTP 429.
- Every `tools/call` writes one row to the append-only `mcp_tool_calls` audit table (args redacted). If the audit insert fails, the call fails. To bound writes, oversized batches and calls beyond twice the limit are refused without an audit row.

| Tool | Kind | What it returns |
|------|------|-----------------|
| `get_usage` | read | Requests, input/output tokens and cost per UTC day, with totals. Optional `provider`/`model` filters. |
| `get_cost_breakdown` | read | Cost by provider or model with each share of the total, plus all-time response-cache counters. |
| `check_budget` | read | Monthly budget, month-to-date spend, remaining, percent used, status (`ok` / `warning` ≥80% / `exceeded` ≥100% / `no_budget`), period end. |
| `simulate_route` | read | Which provider and model a request for `model` would go to, the deciding step and why, using the router's own decision code. Sends nothing. |
| `list_routing_rules` | read | Tenant and global rules in evaluation order. |
| `set_budget` | write, two-step | Dry run, then confirm (below). |

Dates are `YYYY-MM-DD` UTC days, inclusive; the default range is the last 30 days and the maximum is 92. Tool errors come back as `isError: true` results whose text item is `{"error":{"code","message"}}`.

**Changing the budget (`set_budget`).** The key needs the `budget:write` scope (set when the key is created: `POST /api/v1/keys` with `"scopes": ["budget:write"]`, admin only), demo tenants are always refused, and the server needs `MCP_CONFIRM_SECRET` (32+ characters; without it writes are disabled and the rest of MCP still works).

1. Call `set_budget` with `monthlyBudgetUsd` (a number, or `null` to remove the budget) and no `confirmToken`. Nothing changes; you get the projected status and a `confirmToken` valid for 5 minutes.
2. After the user agrees, call it again with the same `monthlyBudgetUsd` and that `confirmToken`. The token is HMAC-signed, bound to the key, tenant and value, and works once. If the budget changed in between, you get `budget_changed`: run the dry run again. Enforcement sees the new budget immediately.

**Claude Code:**

```bash
claude mcp add --transport http llm-gateway http://localhost:3000/mcp \
  --header "Authorization: Bearer lgk_..."
```

**Claude Desktop** (`claude_desktop_config.json`, via [`mcp-remote`](https://www.npmjs.com/package/mcp-remote)):

```json
{
  "mcpServers": {
    "llm-gateway": {
      "command": "npx",
      "args": [
        "mcp-remote",
        "http://localhost:3000/mcp",
        "--header",
        "Authorization:${GATEWAY_AUTH}"
      ],
      "env": { "GATEWAY_AUTH": "Bearer lgk_..." }
    }
  }
}
```

**MCP Inspector (CLI):**

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:3000/mcp \
  --transport http --header "Authorization: Bearer lgk_..." --method tools/list
npx @modelcontextprotocol/inspector --cli http://localhost:3000/mcp \
  --transport http --header "Authorization: Bearer lgk_..." \
  --method tools/call --tool-name check_budget
```

## Key Design Decisions

### 1. Plugin/adapter pattern over a factory switch

Each provider is an independent class implementing `IProviderAdapter` — four methods: `complete()`, `completeStream()`, `estimateTokens()`, and `mapError()`. Adding Cohere or Mistral means writing one file and one line in `onModuleInit()`. A switch statement or factory would require touching the routing layer, the streaming layer, and the error layer every time. The adapter registry gives you a closed core that's open for extension: rate limiting, caching, cost tracking, and streaming all work automatically for any new adapter.

### 2. Sliding window over fixed window for rate limiting

A fixed window (e.g. 60 requests per minute, counter resets at :00) allows bursting: 60 requests at :59 and 60 more at :00 — 120 in two seconds against a nominally 60 RPM limit. The sliding window Lua script atomically removes expired timestamps and counts the remaining window, so the limit is enforced across any 60-second span regardless of wall-clock alignment. The script runs inside a single Redis EVAL call, making the check-and-increment atomic — no race conditions possible between concurrent requests.

### 3. Exact-match cache as V1, semantic cache as V2

The current cache layer hashes `tenant + provider + model + messages + maxTokens + temperature` with SHA-256 for an O(1) exact lookup in Redis. This is simple, deterministic, and has zero false positives. The alternative — vector similarity via pgvector — would return cached results for semantically equivalent but lexically different prompts, dramatically improving hit rates for conversational workloads. pgvector is already installed in the schema (the `pgvector` extension is provisioned). The switch from exact to semantic is an interceptor-level change — the gateway's routing, streaming, and async tail are unaffected.

### 4. Async tail via BullMQ — never block the hot path

Every DB write (request record, daily aggregate, budget flag) happens after `res.end()` in a BullMQ job. The client's latency is purely provider latency — our bookkeeping adds zero milliseconds. The tradeoff is a ~2 second window where a repeat request is a cache miss (the `CacheJob` hasn't finished writing yet), and a tiny risk of lost usage data if the worker crashes before processing. Both are acceptable for a gateway: the miss means one extra provider call, not incorrect data; the job has `attempts: 3` with exponential backoff. Synchronous writes on the hot path would be the wrong trade — a slow Postgres write would appear as gateway latency to the caller.

### 5. Shared database multi-tenancy over schema-per-tenant

Every table has a `tenantId` UUID column. `BaseRepository` enforces it on every query — calling without `tenantId` throws `MissingTenantIdError` at construction time, not at query time. Schema-per-tenant (a separate Postgres schema or database per tenant) gives stronger isolation but makes migrations a nightmare at scale — you'd need to migrate N schemas for every change. Shared-schema with enforced column scoping is the correct choice for an early-stage gateway: it migrates once, scales horizontally, and the `BaseRepository` pattern makes cross-tenant data leaks structurally impossible rather than just convention-dependent.

## Tech Stack

| Layer | Technology | Why |
|-------|-----------|-----|
| Backend | NestJS + TypeScript strict | Modular DI, decorators match the middleware/guard/interceptor architecture, strict TS catches class of bugs at compile time |
| Database | PostgreSQL + pgvector | Relational integrity for cost accounting; pgvector available for semantic cache V2 without changing infra |
| Cache/sessions | Redis | Sub-millisecond auth cache, atomic Lua rate limiting, BullMQ backing store |
| Queue | BullMQ (Bull v4) | Reliable at-least-once delivery, retries with backoff, zero hot-path latency |
| Providers | OpenAI, Anthropic, Gemini | Covers GPT-4o, Claude, Gemini — adapter pattern makes adding more a one-file change |
| Dashboard | React + Vite + Recharts + shadcn/ui | Fast dev loop, composable chart primitives, accessible component library |

## Development

### Running tests

```bash
npm test            # unit tests only (3 skipped — require live provider keys)
npm run test:int    # integration tests against real Postgres + Redis (see below)
npm run test:cov    # coverage report
```

### Integration tests (`npm run test:int`)

Runs `test/**/*.int-spec.ts` in band against a real local Postgres and Redis,
using the free `mock` provider (no paid API calls). Settings come from the
committed `.env.test` (dummy values only):

- Postgres: `postgresql://gateway@localhost:5432/llmgateway_test`
- Redis: `redis://localhost:6379/15`

Override with `TEST_DATABASE_URL` / `TEST_REDIS_URL`. The harness **refuses to
run** unless the host is local, the database name ends in `_test` and the Redis
DB index is 15. Global setup creates the database if it is missing and runs
`prisma migrate deploy`; each test file truncates every app table and flushes
Redis DB 15 between tests. Set `TEST_LOG=1` to see app logs.

Helpers in `test/integration/helpers/`: `bootApp()`, `resetDb()`,
`flushRedis()`, `seedMockTenant()`, `waitFor()`, SSE parsing.

### Mock provider

A deterministic, offline provider for tests and demos. Enable it with
`MOCK_PROVIDER_ENABLED=true` (default `false`). Startup **fails** if it is
enabled with `NODE_ENV=production`.

- Models: any `mock-*` name, e.g. `mock-small`, `mock-large`.
- Prompt tokens: `ceil(chars of all message contents / 4)` (directives excluded).
- Completion: `max_tokens` (default 50) words `tok1 tok2 …`; streams one SSE
  chunk per token. The gateway always sends `max_tokens` (the request's, else
  the tenant's `default_max_tokens`, 50 for seeded mock tenants), so mock
  replies end with `finish_reason: "length"`. The final internal stream chunk carries `usage`.

Put scenario directives in the **last user message** (several are allowed;
they are stripped before counting tokens):

| Directive | Effect |
| --- | --- |
| _(none)_ | Success |
| `[[mock:fail_before]]` | `503 provider_unavailable` (not retryable) before any output |
| `[[mock:fail_after=N]]` | Stream: N chunks, then the error (`{"error":true}`, `[DONE]`). Non-stream: 503 |
| `[[mock:slow=MS]]` | Wait MS between stream chunks, or once before a non-stream reply |
| `[[mock:no_usage]]` | Final stream chunk carries no usage |
| `[[mock:retryable_once]]` | Non-stream: first attempt fails retryably, the gateway's retry succeeds |
| `[[mock:overrun=N]]` | Returns `max_tokens + N` completion tokens (ignores the limit), to exercise a settle above the reservation |

### Billing dev environment (manual testing with the mock, port 3100)

A reproducible manual setup with its own Postgres database and Redis DB 14, so
it never touches the main dev or demo data. All settings come from the
committed `.env.billing-dev` (dummy local values only, not secrets). No real
provider keys are needed: only the free `mock` provider is configured.

```bash
# 0. Once (or to start fresh): create the database
#    (to reset: dropdb -h localhost -U gateway llmgateway_billing_dev)
createdb -h localhost -U gateway llmgateway_billing_dev

# 1. Apply migrations
npm run dev:billing:migrate

# 2. Seed: tenant, API key (printed only when created), mock provider config
#    re-encrypted with the current ENCRYPTION_KEY, mock model_pricing, then
#    the default rate card (scripts/seed-rate-card.ts): version 1 effective
#    2026-01-01, markup DEFAULT_MARKUP_BPS (default 2000 = 20%), one tier per
#    model and direction priced round(usd_per_1k / USD_PER_CREDIT × 1e6) µcr
#    per 1k (USD_PER_CREDIT default 0.001). Safe to run again at any time;
#    an existing default card is left alone. It also creates the tenant's
#    ledger, sets default_max_tokens = 50 and grants 1,000 credits once
#    (MOCK_SEED_CREDITS=1 npm run dev:billing:seed grants 1 instead, to reach
#    a 402 quickly; changing it on a re-run is a 409, so reset the DB).
npm run dev:billing:seed

# 3. Build and start on :3100 (seed before starting: prices load at boot)
npm run build
npm run dev:billing:start

# 4. Call it with the key from step 2
KEY=lgk_...
curl localhost:3100/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"mock-small","max_tokens":5,"messages":[{"role":"user","content":"hi"}]}'
curl -N localhost:3100/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"mock-small","stream":true,"max_tokens":5,
       "messages":[{"role":"user","content":"hi [[mock:fail_after=3]]"}]}'

# 5. Inspect what was metered
psql -h localhost -U gateway llmgateway_billing_dev -c \
  'SELECT status, "promptTokens", "completionTokens", "costUsd" FROM requests ORDER BY "createdAt" DESC LIMIT 5;'
# Billing source of truth (one row per metered request; id = X-Usage-Event-Id)
psql -h localhost -U gateway llmgateway_billing_dev -c \
  'SELECT outcome, usage_source, count(*) FROM usage_events GROUP BY 1,2 ORDER BY 1;'
# One charge per event (µcr, 1 credit = 1,000,000 µcr)
psql -h localhost -U gateway llmgateway_billing_dev -c \
  'SELECT e.outcome, c.billable, c.non_billable_reason, v.version, c.total_ucr
   FROM usage_events e JOIN usage_charges c ON c.usage_event_id = e.id
   LEFT JOIN rate_card_versions v ON v.id = c.rate_card_version_id ORDER BY e.occurred_at;'

# 6. Rate cards. The tenant's effective prices (credits as decimal strings):
curl localhost:3100/api/v1/billing/rate-card -H "Authorization: Bearer $KEY"
# Admin: find the default card id, then schedule a new price version. It must
# start in the future and after the card's latest version, and it is a
# complete price list: re-list EVERY model the latest version prices (both
# directions; per direction tiers start at 0, starts increase, prices never
# increase), or name a model in "remove_models" to drop it on purpose (a
# dropped model is not billed). Otherwise 422, with "missing_models".
# Effective versions are immutable (DB trigger).
ADMIN='Authorization: Bearer billing-dev-admin-secret'
curl localhost:3100/api/v1/admin/rate-cards -H "$ADMIN"
curl localhost:3100/api/v1/admin/rate-cards/<card id>/versions -H "$ADMIN" \
  -H 'Content-Type: application/json' -d '{
    "effective_from":"2027-01-01T00:00:00Z","markup_bps":1500,"items":[
     {"provider":"mock","model":"mock-small","direction":"input","tier_start_tokens":0,"ucr_per_1k_tokens":400000},
     {"provider":"mock","model":"mock-small","direction":"output","tier_start_tokens":0,"ucr_per_1k_tokens":1200000},
     {"provider":"mock","model":"mock-small","direction":"output","tier_start_tokens":1000000,"ucr_per_1k_tokens":1000000},
     {"provider":"mock","model":"mock-large","direction":"input","tier_start_tokens":0,"ucr_per_1k_tokens":2500000},
     {"provider":"mock","model":"mock-large","direction":"output","tier_start_tokens":0,"ucr_per_1k_tokens":12000000}],
    "remove_models":[]}'
# To drop mock-large instead: leave its items out and send
#   "remove_models":[{"provider":"mock","model":"mock-large"}]
curl localhost:3100/api/v1/admin/rate-cards/<card id>/versions -H "$ADMIN"
# A tenant-specific card (models it does not price fall back to the default):
curl localhost:3100/api/v1/admin/rate-cards -H "$ADMIN" \
  -H 'Content-Type: application/json' -d '{"tenant_id":"<tenant id>","name":"Negotiated"}'

# 7. Wallet and ledger (credits as decimal strings; 1 credit = 1,000,000 µcr).
#    Admin grant: Dr grants · Cr customer_available. Idempotent on
#    idempotency_key: the same body again → 200 with "replayed": true; the same
#    key with a different body → 409 idempotency_conflict.
TENANT=$(psql -h localhost -U gateway llmgateway_billing_dev -tAc \
  "SELECT id FROM tenants WHERE slug = 'mock-tenant'")
curl localhost:3100/api/v1/admin/tenants/$TENANT/credits -H "$ADMIN" \
  -H 'Content-Type: application/json' \
  -d '{"amount":"50","idempotency_key":"welcome-1","memo":"Welcome credits"}'
# The tenant's wallet (available, reserved, min_balance, spendable) and its
# journal history, newest first (pass next_cursor as ?cursor= for more):
curl localhost:3100/api/v1/billing/wallet -H "Authorization: Bearer $KEY"
curl "localhost:3100/api/v1/billing/ledger?limit=20" -H "Authorization: Bearer $KEY"
# Balances per ledger account (µcr; kept by a trigger on ledger_postings):
psql -h localhost -U gateway llmgateway_billing_dev -c \
  "SELECT code, balance, min_balance FROM ledger_accounts WHERE tenant_id = '$TENANT' ORDER BY code;"
# Reservations (one per non-cached call; held → settled | released | expired):
psql -h localhost -U gateway llmgateway_billing_dev -c \
  'SELECT status, count(*), sum(amount_ucr), sum(written_off_ucr) FROM reservations GROUP BY 1;'
```

Lost the API key? A re-run of the seed does not print it again (raw keys are
never stored). Create another with the dummy admin secret:

```bash
curl localhost:3100/api/v1/keys -H 'Authorization: Bearer billing-dev-admin-secret' \
  -H 'Content-Type: application/json' -d '{"tenant_id":"<id printed by the seed>","name":"dev"}'
```

`scripts/seed-mock.ts` refuses any database that is not on localhost or not
named `llmgateway_billing_dev` / `*_test`. Starting the server rewrites
`openapi.json`; discard that change.

### Credits: reserve, settle, release

Every non-cached `POST /v1/chat/completions` reserves credits before the
provider is called, and is settled after the response. There is no switch
to turn this off.

- **Reservation:** an upper bound of the charge: the prompt bound (UTF-8
  bytes + 8 per message) and `max_tokens` priced with the tenant's rate card
  at the current period totals. If the request has no `max_tokens`, the
  tenant's `default_max_tokens` is used **and sent to the provider**.
- **Headers** on success (JSON and SSE): `X-Credits-Reserved` (the amount
  held) and `X-Credits-Available` (spendable after the hold). The final
  charge is not a header (settle runs after the response); look it up by
  `X-Usage-Event-Id` in `GET /api/v1/billing/ledger` (`settle:<id>`).
- **402 `insufficient_credits`** (`required_credits`, `available_credits`):
  not enough spendable credit for the reservation. **422
  `model_not_priced`**: no rate-card price for the resolved model. In both
  cases the provider is not called and nothing is metered.
- **Settle:** charge ≤ hold → the rest is released; charge > hold (overrun)
  → the extra comes from available credit, and anything beyond that is
  written off (the balance never goes below `min_balance`); a pre-output
  error → full release. Cache hits reserve and charge nothing.
- **Sweeper:** every minute, held reservations older than
  `RESERVATION_TTL_SECONDS` (default 900) are released (`expired`). A late
  event is then charged directly from available credit.
- **Existing tenants need a grant** (`POST /api/v1/admin/tenants/:id/credits`)
  before they can make calls; until then every call is 402. The mock seeds
  and test helpers grant credits.

### Adding a new provider

```typescript
// 1. Implement the interface (src/modules/providers/adapters/cohere/)
export class CohereAdapter implements IProviderAdapter {
  readonly name = 'cohere';

  async complete(req: GatewayRequest, apiKey: string): Promise<GatewayResponse> { ... }
  async *completeStream(req: GatewayRequest, apiKey: string): AsyncGenerator<StreamChunk> { ... }
  estimateTokens(messages: Message[]): number { return /* char count / 4 */ }
  mapError(err: unknown): GatewayError { ... }
}

// 2. Register it — one line in ProvidersModule.onModuleInit()
registry.register(new CohereAdapter());

// Done. Routing, caching, rate limiting, cost tracking, and streaming all work automatically.
```

Add a pricing row to `model_pricing` in `scripts/seed-dev.ts` and the adapter is fully integrated.

### Project structure

```
src/
  common/          # Guards, interceptors, filters, decorators, base repo, logger
  config/          # Joi-validated environment config
  modules/
    gateway/       # POST /v1/chat/completions — routing, streaming, response shaping
    providers/     # Adapter registry, per-provider adapters, provider config CRUD
    router/        # 5-step routing waterfall + model prefix map
    cache/         # CacheInterceptor, CacheService, cache key hash
    usage/         # UsageJob (BullMQ), CacheJob, CostCalculator, BudgetChecker
    rate-limit/    # Sliding window Lua, RateLimitService, RateLimitGuard
    analytics/     # Usage/cost/cache/request log endpoints
    api-keys/      # Key generation, revocation, SHA-256 storage
    tenants/       # Tenant CRUD
  health/          # /health and /health/ready probes
  prisma/          # PrismaService singleton
dashboard/         # React + Vite frontend
```

## Roadmap

- [ ] Semantic cache — pgvector cosine similarity for near-duplicate prompt hits
- [ ] Circuit breaker — automatic provider fallback on sustained errors
- [ ] AI routing agent — autonomous model selection based on cost/latency/quality signals
- [ ] Budget forecasting — project month-end spend from current trajectory
- [ ] MCP server — expose the gateway as a Model Context Protocol tool
- [ ] Streaming cost — real token counts from provider stream metadata
