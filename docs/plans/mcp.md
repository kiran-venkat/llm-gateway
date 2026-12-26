# MCP server: contract

Status: contract frozen 2026-12-26, amended the same day (error shape, audit delete, rate limit, budget flag, scopes, token, date range; audit of malformed tools/call; batch cap, per-message limit and audit ceiling). Implementation on `feat/mcp-server`; black-box contract tests on `feat/mcp-contract-tests`.

## Goal

Expose the gateway as a Model Context Protocol server, so that Claude Code, Claude Desktop or any MCP client can ask about one tenant's usage, cost, budget and routing. The server has one guarded write: changing the monthly budget, done as a dry run followed by a confirmation. Every tool call is audited.

## Non-goals

- No change to proxy hot-path behaviour (`/v1/chat/completions` and related).
- No MCP access to other tenants or to admin functions. No provider calls from MCP tools.
- No deploy-config changes beyond documenting the new optional env var.

## Transport and auth

- Use the official TypeScript SDK `@modelcontextprotocol/sdk`, the latest 1.x release at build time. Use `McpServer` and `StreamableHTTPServerTransport`.
- Run in **stateless mode**: no session id, a fresh server and transport per request (see the SDK's stateless example). JSON responses are fine. This keeps horizontal scaling free.
- Endpoint: `POST /mcp`, mounted in the Nest app. `GET /mcp` and `DELETE /mcp` return 405, with a JSON-RPC error body.
- Auth: `Authorization: Bearer <tenant API key>`, enforced by the existing `AuthGuard` before any MCP handling. A missing, invalid, expired or inactive key returns HTTP 401. The tenant and API key come **only** from the `AuthContext`.
- Batches: a JSON-RPC batch holds at most **10 messages**. A larger batch gets HTTP 400 with a JSON-RPC error body (`id: null`), is not audited, runs nothing, and costs 1 against the limit below.
- Rate limit: 60 MCP **messages** a minute per API key, in a Redis sliding window under `tenant:{id}:mcp:rl:{apiKeyId}`, on the existing Lua limiter (extended with an atomic cost argument; existing callers unchanged). Every JSON-RPC message in an authenticated `POST /mcp` counts (initialize, tools/list, tools/call, ping, notifications): a single message costs 1, a batch of n costs n, all or nothing. A POST that does not fit is over the limit as a whole. Over the limit:
  - `tools/call` messages get a `rate_limited` tool error (the error shape below), audited with `tool` = `params.name` truncated to 64 characters, or `'unknown'` if it is missing, but only **up to an audit ceiling of 2× the limit**: per key per window, at most 60 more over-limit `tools/call` messages are audited (the 61st–120th), counted in a second window under `tenant:{id}:mcp:rlover:{apiKeyId}` (a batch takes one slot per `tools/call`, all or nothing);
  - beyond the ceiling, the whole POST gets HTTP 429 with a JSON-RPC error body and **no audit row**, and the server logs one warning per key per window (deduplicated with `SET NX` on `tenant:{id}:mcp:rlwarn:{apiKeyId}`, TTL one window). Audit writes are so bounded to about 120 rows per key per minute;
  - any other JSON-RPC method gets HTTP 429 with a JSON-RPC error body, and is not audited. A batch mixing `tools/call` with other requests gets 429; its `tools/call`s are audited while under the ceiling.
- Server info: name `llm-gateway`, version from package.json. The `instructions` text explains the tools and the two-step budget flow.

## Tenant isolation (hard rule)

- No tool accepts a tenant id, API key id or any other identity argument. Input schemas are **strict**: unknown keys are rejected with `invalid_input`.
- Every query is scoped by `AuthContext.tenantId`, through repositories that already enforce scoping (see the CLAUDE.md code rules).

## Tools

Dates are `YYYY-MM-DD`, read as UTC days, with `from` and `to` inclusive. The default range is `from` = today − 29 and `to` = today, as UTC dates (30 days). A range of 92 inclusive days is allowed; 93 is rejected. A range with `from > to` or longer than 92 days returns `invalid_input`, and so do impossible dates (`2026-02-30`), unpadded dates (`2026-1-5`) and datetimes. Money amounts are JSON numbers in USD.

Every tool returns `structuredContent` only on success (see Errors).

Every tool returns `structuredContent` that matches its declared `outputSchema`, plus a short human-readable `text` content item. Read tools carry the annotations `readOnlyHint: true, openWorldHint: false`. `set_budget` carries `readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false`.

### 1. `get_usage`
Input: `{ from?: date, to?: date, provider?: string(<=50), model?: string(<=100) }`
Output:
```
{ from, to,
  totals: { requests, inputTokens, outputTokens, costUsd },
  series: [ { date, requests, inputTokens, outputTokens, costUsd } ] }  // one entry per day with data, ascending
```
Source: the same data the `/api/v1/analytics/usage` endpoint uses. Reuse that service; don't duplicate the queries. `inputTokens` / `outputTokens` map to `usage_daily.promptTokens` / `completionTokens`.

### 2. `get_cost_breakdown`
Input: `{ from?: date, to?: date, groupBy?: 'provider' | 'model' }` (default `provider`)
Output:
```
{ from, to, groupBy, totalCostUsd,
  groups: [ { key, requests, costUsd, sharePct } ],   // costUsd desc
  cache:  { hits, misses, hitRatePct, savedUsd } }
```
Source: reuse the analytics cost and cache services. `sharePct` and `hitRatePct` are 0–100 with 2 decimals, and 0 when there is nothing to divide. The `cache` stats are **all-time** (the CacheService Redis counters have no date dimension), not limited to the range; the tool description says so.

### 3. `check_budget`
Input: `{}`
Output:
```
{ monthlyBudgetUsd: number|null, monthToDateSpendUsd, remainingUsd: number|null,
  pctUsed: number|null, status: 'ok'|'warning'|'exceeded'|'no_budget', periodEndsAt: ISO datetime }
```
Use the same semantics and thresholds as `BudgetCheckerService`. Reuse it rather than re-deriving them.

### 4. `simulate_route`
Input: `{ model: string(1..100), provider?: string(<=50) /* simulates the x-provider header */, tag?: string(<=100) /* simulates x-tag */ }`
Output:
```
{ provider, model,
  step: 'header' | 'rule' | 'exact_model' | 'model_prefix' | 'fallback',
  rule: { id, name, priority, scope: 'tenant'|'global' } | null,
  explanation: string }
```
When no route resolves, return a tool error with code `no_route`.
- It must use **the same decision code** as `RouterService.resolve`. Refactor `resolve` into a pure decision function that returns the step, and have both callers use it. The existing router tests must pass unchanged, proving the behaviour didn't change.
- No side effects: no provider call, job, cache, rate-limit, billing or DB write.

### 5. `list_routing_rules`
Input: `{ includeInactive?: boolean }` (default false)
Output: `{ rules: [ { id, name, priority, conditions, targetProvider, targetModel, isActive, scope: 'tenant'|'global' } ] }`, in the same order the router evaluates them.

### 6. `set_budget` (guarded write, two-step)
Input: `{ monthlyBudgetUsd: number | null, confirmToken?: string(<=2048) }`
- `monthlyBudgetUsd`: `null` clears the budget. Otherwise it must satisfy `0 < x <= 999999.9999` with at most 4 decimals, matching the DB's `Decimal(10,4)`.

**Permission.** The caller's API key must hold the scope `budget:write`. The scope check reads the key's scopes **from the DB at call time** (tenant-scoped), not from the 300 s cached `AuthContext`, so revoking the scope takes effect immediately. Add `ApiKey.scopes text[] NOT NULL DEFAULT '{}'` (an additive migration). The admin create-key endpoint accepts optional `scopes`, from the allowlist `['budget:write']`. Demo tenants (`isDemo`) are always denied. When the key lacks the scope, both steps fail with `forbidden`, so a model never even receives a token. When `MCP_CONFIRM_SECRET` is unset, writes are disabled and both steps fail with `writes_disabled`. The app must still boot without it.

**Step 1: dry run** (no `confirmToken`). Writes nothing except the audit row. Output:
```
{ applied: false, currentMonthlyBudgetUsd: number|null, proposedMonthlyBudgetUsd: number|null,
  monthToDateSpendUsd, projectedStatus: 'ok'|'warning'|'exceeded'|'no_budget',
  confirmToken: string, expiresAt: ISO datetime }
```

**Step 2: confirm** (same `monthlyBudgetUsd`, plus `confirmToken`). Output:
```
{ applied: true, previousMonthlyBudgetUsd: number|null, currentMonthlyBudgetUsd: number|null, auditId: uuid }
```

**Confirm token.** JWT-style: `payloadB64 = base64url(JSON(payload))`, `sig = base64url(HMAC-SHA256(key = MCP_CONFIRM_SECRET as UTF-8, message = the payloadB64 string))`, token = `payloadB64 + '.' + sig`. The payload is `{ v:1, tenantId, apiKeyId, proposed, previous, nonce: uuid, exp: unix seconds (now+300) }`. Verification happens in this order:
1. Signature, compared timing-safe. Malformed, tampered, bad base64, a signature of the wrong length, or signed with a different secret gives `confirm_invalid` (never `internal_error`).
2. `exp` gives `confirm_expired`.
3. `tenantId` and `apiKeyId` must match the caller, and `proposed` must equal the request's `monthlyBudgetUsd`. Any mismatch gives `confirm_invalid`.
4. Single use: `SET tenant:{id}:mcp:confirm:{nonce} 1 NX EX 600`. If the key already exists, that gives `confirm_replayed`.
5. Compare-and-set inside one DB transaction with the audit insert: `UPDATE tenants SET monthly_budget_usd = proposed WHERE id = tenantId AND monthly_budget_usd IS NOT DISTINCT FROM previous`. If 0 rows change, that gives `budget_changed`, and the client must run the dry run again.

After a successful apply, enforcement must see the new budget straight away, in both directions: recompute the status with `BudgetCheckerService` and immediately `SET tenant:{id}:budget:exceeded` (TTL `secondsUntilEndOfMonth()`) if it is now exceeded, or `DEL` it if not. Also invalidate any tenant or auth cache that carries `monthlyBudgetUsd` (see `rate-limit.guard.ts`, `usage.job.ts`, `tenants.service.ts` and `budget-checker.service.ts`).

## Errors

Tool-level failures are returned as a tool result with `isError: true` and **no `structuredContent`**: `{ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code, message } }) }] }`. (The SDK `Client` validates any `structuredContent` against the tool's `outputSchema` once it has called `tools/list`, so an error object there would make clients throw instead of returning the error.) Success results keep `structuredContent` matching `outputSchema`. Codes:
`invalid_input`, `forbidden`, `writes_disabled`, `confirm_invalid`, `confirm_expired`, `confirm_replayed`, `budget_changed`, `no_route`, `rate_limited`, `internal_error`.
- Input validation runs **inside our tool wrapper**, so invalid input is audited and returned as `invalid_input` rather than as a bare protocol error. `tools/list` must still publish accurate JSON input schemas.
- `internal_error` never leaks stack traces, SQL or internal details.

## Audit log

Add a new table `mcp_tool_calls` with these columns: `id uuid pk`, `tenant_id uuid` (FK to tenants with cascade), `api_key_id uuid null`, `request_id varchar null`, `tool varchar(64)`, `args jsonb`, `outcome varchar(8)` (`'ok'` | `'error'`), `error_code varchar(32) null`, `duration_ms int`, `created_at timestamptz default now()`, plus an index on `(tenant_id, created_at desc)`.
- **Exactly one row per authenticated `tools/call`**, including invalid input, forbidden, rate-limited and errored calls. Two deliberate exceptions bound audit writes (see Rate limit): `tools/call`s in a batch of more than 10 messages (HTTP 400, nothing runs) and over-limit `tools/call`s beyond the 2× audit ceiling (HTTP 429, nothing runs) get no row. That includes a `tools/call` whose params the SDK would reject before any handler runs (no `params`, `name` not a string, `arguments` not an object): it is audited as `invalid_input` under `params.name` (or `'unknown'`), and a single request gets the `invalid_input` tool error. Inside a JSON-RPC batch it is still audited, and the SDK answers it with its protocol error.
- Args are redacted: `confirmToken` is replaced with `"[redacted]"`, and strings are truncated to 256 characters.
- Append-only: a DB trigger rejects UPDATE, and rejects DELETE except through the demo purge path (the existing `llmgw.demo_purge_tenant` setting + `isDemo` check, as `demo_purge_tenant()` uses). There is no cascade exception, so deleting a real tenant that has audit rows is rejected (the same stance as `usage_events`).
- Fail closed: if the audit insert fails, the call fails with `internal_error`. For `set_budget`, the audit row and the budget update share one transaction.

## Docs

- README: an "MCP server" section with the tool table, the two-step budget flow, and setup for Claude Code (`claude mcp add --transport http llm-gateway <url>/mcp --header "Authorization: Bearer <key>"`) and for Claude Desktop (`npx mcp-remote <url>/mcp --header ...`).
- `docs/decisions/ADR-007-mcp-server.md` covering: stateless Streamable HTTP inside the Nest app vs a separate stdio process; the HMAC confirm token vs server-side pending state; audit fail-closed; and scope-gated writes.
- `.env.example`: `MCP_CONFIRM_SECRET`, optional, at least 32 bytes, with writes disabled when absent. Add it to the joi config schema.
- CLAUDE.md: add MCP to the architecture section and update the test counts.

## Tests (acceptance)

- Unit tests: each tool handler, the token sign and verify functions (every failure branch), arg redaction, the pure router decision function, and the scope check.
- Integration tests (real Postgres and Redis, `npm run test:int`), using the SDK `Client` with `StreamableHTTPClientTransport` against the app listening on an ephemeral port:
  - `tools/list` returns exactly the 6 tools, each with its schemas and annotations;
  - each read tool works on seeded data;
  - tenant A's key never sees tenant B's data;
  - identity arguments are rejected;
  - no key or a bad key returns 401;
  - the full `set_budget` happy path, after which budget enforcement sees the new value;
  - every token failure branch, plus `budget_changed` under a concurrent change;
  - a key without `budget:write` and a demo tenant are both denied;
  - `writes_disabled` when the secret is unset;
  - exactly one audit row per call, with the token redacted;
  - UPDATE on `mcp_tool_calls` is rejected;
  - the rate limit, including per-message cost, the 10-message batch cap and the 2× audit ceiling;
  - a `Client` that has called `listTools()` calling a tool that errors gets back an `isError` result, not a thrown exception.
- All green: `npm run lint:ci`, `npx tsc --noEmit`, `npm test`, `npm run test:int`, `npm run build`. Run `npm run test:concurrency` too; it must stay green.
- Smoke test against a locally running server with the MCP Inspector CLI (`npx @modelcontextprotocol/inspector --cli <url>/mcp --transport http --header "Authorization: Bearer ..." --method tools/list`, then a `tools/call`).
