# LLM Gateway — Project Index

## CURRENT STATE

V1: COMPLETE — All phases T01–T56 done
Tests: unit 1119 passing, 3 skipped (live API tests); integration 296 (`npm run test:int`, incl. the 108-test MCP contract suite); concurrency 45 (`npm run test:concurrency`)
Branch: main

## What We Are Building

Production-grade API gateway between applications and LLM providers (OpenAI, Anthropic, Gemini).
Handles: auth, rate limiting, caching, routing, streaming, cost tracking.

## Stack

NestJS + TypeScript strict, Prisma, PostgreSQL + pgvector, Redis, BullMQ

## Architecture (one line per layer)

Request -> RequestIdMiddleware -> AuthGuard -> RateLimitGuard -> CacheInterceptor -> RouterService -> AdapterRegistry -> StreamService -> BullMQ async tail

MCP: POST /mcp -> RequestIdMiddleware -> AuthGuard -> McpService (per-key limit) -> per-request McpServer + stateless StreamableHTTPServerTransport -> McpToolRunner (strict zod validation, audit row, error shape) -> analytics / budget / router services (src/modules/mcp, ADR-007)

## Key Patterns

- Multi-tenancy: shared DB, tenant_id on every table, base repo enforces scoping
- Providers: plugin/adapter pattern, AdapterRegistry maps name to IProviderAdapter
- Rate limiting: Redis sliding window via Lua script, atomic check + increment
- Caching: SHA-256(tenant+provider+model+messages+params) -> Redis exact match
- Async tail: BullMQ for all DB writes after stream ends, never block hot path

## Current Phase

V1 COMPLETE. All phases done T01–T56.

## Reference Docs

- Architecture + decisions: .claude/docs/architecture.md
- Data models all 8 tables: .claude/docs/data-models.md
- API contracts: .claude/docs/api-contracts.md
- Module specs: .claude/docs/module-specs.md
- Task breakdown: .claude/docs/tasks.md
- Spikes: .claude/docs/spikes.md
- V1 scope and limitations: docs/v1-scope-and-limitations.md

## Code Rules (always apply)

- No any type ever
- No console.log, use NestJS Logger
- Every DB query must have tenantId scoping
- Every Redis key prefixed with tenant:{id}:
- Raw API keys never stored, hash ours, encrypt provider keys with AES-256-GCM
- Errors: typed domain exceptions, global exception filter formats them
- Commits: feat(module): description

## Security Rules (never violate)

### userLabel / x-user-id is PII-sensitive
The `x-user-id` request header is stored verbatim in `request_spans.userLabel`.
It MUST be an opaque token (hashed user ID, session UUID, internal reference).
Never store: email addresses, names, phone numbers, or any real user identifiers.
Callers are responsible for pseudonymization before sending the header.
This applies everywhere userLabel flows: GatewayController, GatewayService,
CacheInterceptor, UsageJobData, and UsageRepository.createRequestSpan().

### Message content limits
ChatCompletionRequestDto enforces: max 100 messages per request, max 1,000,000
characters per message content. These limits are enforced by ValidationPipe via
@ArrayMaxSize and @MaxLength decorators. Do not remove or raise these limits
without a documented security review — they prevent oversized payload DoS.

### AdminGuard protects management endpoints
Provider config (POST/DELETE /api/v1/providers), tenant creation, and API key
management require Authorization: Bearer <ADMIN_SECRET>. Do not add AuthGuard
in place of AdminGuard on these endpoints — tenant keys must not have admin access.

## CODEBASE MAP

### Where things live

- Entry point: src/main.ts
- Root module: src/app.module.ts
- All interfaces: src/common/interfaces/
- All shared utils: src/common/utils/
- DB base class: src/common/repositories/base.repository.ts
- Exception filter: src/common/filters/global-exception.filter.ts
- Request ID: src/common/middleware/request-id.middleware.ts
- Config service: src/config/config.service.ts

### Module pattern (every module follows this)

src/modules/<name>/
<name>.module.ts ← NestJS module, wires DI
<name>.service.ts ← business logic, no Prisma here
<name>.repository.ts ← all DB access, extends BaseRepository
<name>.controller.ts ← HTTP layer only, no business logic

### Key interfaces

- IProviderAdapter: src/common/interfaces/provider-adapter.interface.ts
- AuthContext: src/common/interfaces/auth-context.interface.ts
- GatewayRequest: src/common/dto/gateway-request.dto.ts
- GatewayResponse: src/common/dto/gateway-response.dto.ts

### Current task progress

Phase 0: COMPLETE (T01-T06)
Phase 1: COMPLETE (T07-T11)
Phase 2: COMPLETE (T12-T18)
Phase 3: COMPLETE (T19-T23)
Phase 4: COMPLETE (T24-T28)
Phase 5: COMPLETE (T29-T33)
Phase 6: COMPLETE (T34-T38)
Phase 7: COMPLETE (T39-T42)
Phase 8: COMPLETE (T43-T50)
Phase 9: COMPLETE (T51-T56)

---

## Architectural Decisions Log

### TenantsRepository does not extend BaseRepository

Date: Phase 1, T07
Reason: Tenant is the root entity — it has no tenant_id column because
it IS the tenant. BaseRepository's scoping logic would generate
WHERE id = $1 AND tenant_id = $2 which is invalid on this table.
TenantsRepository uses the same PrismaDelegate<T> pattern but without
tenant scoping. This is correct and intentional — do not refactor.

All other repositories (api_keys, requests, usage_daily, etc.)
extend BaseRepository and require tenantId on every call.

### AnthropicAdapter extracts system messages to top-level param

Date: Phase 2, T15
Reason: Anthropic's API does not accept system messages inside the
messages[] array. They must be passed as a separate top-level `system`
string. The adapter uses `.find()` to pick the FIRST system message
(not the last), strips all system messages from the array, and passes
that string as the top-level `system` param before calling the SDK.
Do not change `.find()` to `.findLast()` — the current behavior is
intentional and the tests are written against it.

### GeminiAdapter enforces alternating turn order

Date: Phase 2, T16
Reason: Gemini's API requires strictly alternating user/model turns —
consecutive same-role messages cause a 400 error. The adapter inserts
empty filler messages between consecutive same-role messages.
translateMessages() is public to allow direct unit testing of this logic.

### RouterRepository does not extend BaseRepository

Date: Phase 3, T19
Reason: Routing rules can be global (tenantId = NULL) or tenant-specific.
The query needs OR [{ tenantId }, { tenantId: null }] which BaseRepository's
mandatory tenantId scoping cannot express. RouterRepository uses raw Prisma
directly and is the only repo with a NULL-aware query. Do not refactor.

### StreamService.onComplete fires after res.end()

Date: Phase 3, T22
Reason: The client must receive their complete SSE stream before any
blocking work (BullMQ enqueue, DB writes) happens. proxy() calls res.end()
first, then immediately calls onComplete(). This guarantees the hot path
is never blocked by bookkeeping. Spike 01 confirmed SSE chunks flow in
real time (not buffered) via res.write() + flushHeaders().

### RequestIdMiddleware runs before all guards

Date: Phase 3, T23
Reason: X-Request-Id must appear on every response — including 401s from
AuthGuard, 500s from unknown errors, and SSE streams. The middleware stamps
req.requestId and the response header at entry, before any guard can throw.
GlobalExceptionFilter reads req.requestId (not the header) so all error
responses carry the same ID. Clients may supply their own X-Request-Id
which is honoured and echoed back unchanged.

### GatewayController uses @Res() without passthrough

Date: Phase 3, T22
Reason: The streaming path calls res.write()/res.end() directly inside
StreamService.proxy(), so NestJS must not attempt to serialize the return
value. Using @Res() (passthrough: false) gives the controller full ownership
of the response lifecycle. Non-streaming path calls res.status(200).json()
manually. Both paths call res.status(200) explicitly because NestJS defaults
to 201 for POST routes when passthrough is disabled.

### AnthropicAdapter hardcodes max_tokens default of 1024

Date: Phase 2, T15
Reason: Anthropic's API requires max_tokens — it has no server-side default
and will reject calls where max_tokens is absent. We default to 1024 when
the caller does not specify. This is intentionally conservative to avoid
runaway costs. Do not remove the ?? 1024 fallback.

### AnthropicAdapter imports APIError as named export

Date: Phase 2, T15
Reason: `APIError` must be imported as a named export (`import { APIError }`)
not as `Anthropic.APIError`. When Jest mocks the module, named exports are
preserved in the mock module object but namespace-style access (`Anthropic.APIError`)
points to the mock default and instanceof checks fail. The named import
keeps mapError() instanceof checks working in both real and test contexts.

### GeminiAdapter mapError uses string.includes() not structured codes

Date: Phase 2, T16
Reason: The Google Generative AI SDK does not expose structured error codes
or typed error classes — errors surface as plain JavaScript Error objects
with status codes embedded in the message string. String matching on the
message is the only reliable detection method available. If Google adds
structured error types in a future SDK version, this can be replaced.

### GeminiAdapter translateMessages mutates the mapped message object

Date: Phase 2, T16
Reason: When prepending system content to the first user message,
translateMessages() finds the first GeminiMessage with role 'user' and
mutates its parts[0].text in place. The mapped array is local to this call,
so mutation is safe — the original request.messages are not modified.
This avoids a full re-map pass over the array.

### RouterService null/empty conditions match every request

Date: Phase 3, T19
Reason: matchesConditions() returns true when conditions is null, undefined,
or an empty object. This allows routing rules to act as unconditional
catch-alls: a rule with no conditions will match any request. A rule with
conditions that include only model_pattern will only test the model field.
This is AND logic — all specified conditions must match; absent conditions
are not tested. Do not change null/empty to "reject everything".

### RouterService undefined maxTokens silently fails token-based rules

Date: Phase 3, T19
Reason: If request.maxTokens is undefined and a routing rule has a
max_tokens_gt or max_tokens_lt condition, matchesConditions() returns false
(the rule does not match). This is intentional — a request with no token
constraint cannot satisfy a token-based routing rule. Be aware that this
means token-based rules are silently skipped for requests that omit max_tokens.

### MODEL_PREFIX_MAP is order-dependent; first match wins

Date: Phase 3, T19
Reason: RouterService.resolve() iterates MODEL_PREFIX_MAP and returns on the
first matching prefix. The 'o1' entry must appear before any other entry whose
prefix could match 'o1-mini' (there is none today, but be careful if adding
new OpenAI model families). When adding new prefixes, shorter/more-specific
prefixes must come before longer/catch-all ones within the same provider family.

### ProvidersModule instantiates adapters with new() in onModuleInit

Date: Phase 2, T13
Reason: Adapters (AnthropicAdapter, OpenAIAdapter, GeminiAdapter) create SDK
client instances per-request inside complete()/completeStream() — they have
no constructor dependencies and do not need NestJS DI. They are registered
via new() inside onModuleInit() so the registry is populated before any
request handler runs. Do not add constructor parameters to adapters; if an
adapter needs a NestJS service, refactor it as a proper NestJS provider.

### AuthGuard lastUsedAt update is fire-and-forget

Date: Phase 1, T09
Reason: Updating last_used_at on every authenticated request is bookkeeping
— the client must not pay the latency cost. The update is void-ed with a
.catch() logger fallback. A failed update only means staleness in the
lastUsedAt column; it does not affect auth correctness.

### GatewayError.retryable is defined but no retry loop exists yet

Date: Phase 2, T12
Reason: retryable is a forward-looking field populated by all adapters and
surfaced in error responses. The gateway does NOT currently retry failed
provider calls — that is planned for Phase 4. For now retryable informs the
_client_ whether it is safe to retry. Do not add a retry loop without a
circuit-breaker and jitter to avoid thundering-herd against the provider.

### RateLimitGuard estimates tokens before any Redis call

Date: Phase 4, T26
Reason: Token estimation is pure CPU arithmetic (character count / 4). It must
run before checkRpm() increments the sliding window counter. If TPM would reject
the request, an RPM slot must not be consumed first — that would cause phantom
RPM decrements for requests that were always going to be blocked. CPU work is
free; Redis round-trips are not. Never move estimateTokens() inside or after the
RPM check block.

### ProviderStatusService uses Promise.allSettled not Promise.all

Date: Phase 4, T28
Reason: One down or unreachable provider must never cause the entire
GET /api/v1/providers/status endpoint to throw. Promise.all rejects as soon as
any promise rejects; Promise.allSettled always resolves with a per-promise
result. checkProvider() also has its own try/catch so it always fulfills, making
allSettled doubly defensive — it catches the rare case where checkProvider()
itself throws (e.g. decrypt failure). Do not replace with Promise.all.

### Provider status route declared before /:provider param route

Date: Phase 4, T28
Reason: Express matches routes top-to-bottom. If DELETE /:provider appeared
before GET /status, a GET /status request would match /:provider with
provider = 'status'. The @Get('status') handler must be declared before
@Delete(':provider') in the controller class. NestJS preserves declaration
order when registering Express routes.

### RateLimitResult carries limit field to avoid extra DB lookup in controller

Date: Phase 4, T27
Reason: The X-RateLimit-Limit-Rpm response header requires the configured RPM
limit value. Rather than having the controller re-query ProviderConfigsRepository
to get the limit (adding a DB round-trip on every request), runScript() in
RateLimitService accepts limit as a parameter and returns it in RateLimitResult.
The controller reads rateLimit.limit directly from the already-computed result.
Do not remove the limit field from RateLimitResult.

### StreamService stream errors keep HTTP 200 and write SSE error event

Date: Phase 3, T22
Reason: SSE uses a single long-lived HTTP connection. Once the 200 OK and
SSE headers are flushed to the client, it is impossible to change the HTTP
status code — the headers are already on the wire. A mid-stream provider
error is therefore signalled as a structured SSE data event
`{ error: true }` followed by [DONE], which clients can detect and surface
as an error to the end user. This is the standard SSE error pattern.

### Cache end-to-end verified: identical prompts return in 0ms from Redis

Date: Phase 5, T31
Reason: Live test confirmed the full cache loop: first request hits provider
(~500ms), response stored in Redis via BullMQ CacheJob. Second identical
request is intercepted before routing, served from Redis in <1ms.
The ~2s window between miss and first possible hit is acceptable — BullMQ
processes the CacheJob async after the response is already delivered to the
client. No synchronous write on the hot path.

### BullMQ CacheJob runs async — ~2s window where a repeated request is a miss

Date: Phase 5, T31
Reason: CacheJob is enqueued fire-and-forget after the provider response is
delivered. BullMQ processes it within ~1-2s depending on worker load. During
this window, a second identical request will be a cache miss. This is a
deliberate trade-off: synchronous Redis write would add latency to every
cacheable response. The window is narrow and the worst case is one extra
provider call per burst, not correctness failure.

### gw-cached- prefix on cached response IDs distinguishes hits from live responses

Date: Phase 5, T30
Reason: Cache hits fabricate an OpenAI-compatible response object with a
generated ID. The ID uses the format `gw-cached-{uuid}` so that logs,
dashboards, and downstream systems can distinguish cache-served responses
from live provider responses without inspecting headers. Live responses
carry IDs from the provider (e.g. `chatcmpl-...` for OpenAI).

### API response shapes: spec is the contract, implementation conforms to spec

Date: Phase 5, T33
Reason: Never update the spec to match a wrong implementation — fix the
implementation. The spec defines the external contract that clients depend on.
Renaming internal field names (e.g. hitRatePct → hit_rate) is a safe internal
change; changing the spec would break clients silently.

### Cost fields use raw floating point, not rounded to 4 decimal places

Date: Phase 5, T33
Reason: LLM costs are sub-cent. 4 decimal place rounding zeroes out small
values (e.g. 24 tokens × $0.002/1K = $0.000048 rounds to $0.0000). All cost
fields must preserve full precision — return the raw computed number and let
JSON serialization handle precision naturally. Minimum effective precision
is 8 decimal places for token-level cost granularity.

### top_entries in cache stats is wired but empty until CacheJob writes to cache_entries

Date: Phase 5, T33
Reason: CacheService.getStats() queries cache_entries ordered by hitCount DESC
limit 10. The query, interface, and Prisma call are all correct. top_entries
returns [] because CacheJob currently only writes to Redis — it does not upsert
into cache_entries. Populating this table is a future task. Do not remove the
query or treat empty top_entries as a bug.

### T32 (cache metadata headers) was already complete in T30

Date: Phase 5, T32
Reason: CacheInterceptor sets all required headers at the point of cache
hit/miss decision: X-Cache-Hit (true/false), X-Cache-Type (exact),
X-Gateway-Provider, X-Gateway-Model, X-Latency-Ms. These were implemented
as part of T30 when the interceptor was built. T32 required no additional code.

### Budget exceeded flag: Redis key TTL is the reset mechanism — no cron needed

Date: Phase 6, T37
Reason: When BudgetCheckerService detects exceeded status, UsageJob sets
`tenant:{id}:budget:exceeded = '1'` with TTL = secondsUntilEndOfMonth().
The key expires automatically at the start of the next billing month.
No cron job, no scheduled task — the TTL IS the reset. secondsUntilEndOfMonth()
uses new Date(year, month+1, 1) to find the next month boundary precisely.

### Budget check in RateLimitGuard is after RPM, before TPM

Date: Phase 6, T37
Reason: RPM slot is consumed as a deliberate signal that the request was
attempted. Budget check is read-only (Redis GET) and placed after RPM so
the attempt is counted, but before TPM so no token weight is added for a
request that will be rejected anyway. This ordering is intentional — do not
move the budget check before checkRpm().

### NULL monthlyBudgetUsd = no limit = always ok

Date: Phase 6, T37
Reason: If a tenant has no monthlyBudgetUsd configured, BudgetCheckerService
returns { status: 'ok', pct: null } immediately without querying usage_daily.
This is the default for all tenants until an admin sets a budget. pct: null
signals "no limit" to callers. Do not treat null as 0 or as exceeded.

### BudgetCheckerService aggregates usage_daily, not requests table

Date: Phase 6, T37
Reason: usage_daily has one row per tenant/provider/model/date with pre-summed
totalCostUsd. A SUM over usage_daily for the current month is O(providers × models × days)
— typically tens of rows. Querying the raw requests table would be O(total requests),
potentially millions of rows. Always use usage_daily for budget calculations.

### UsageJob sequence: createRequest → upsertDailyUsage → checkBudget

Date: Phase 6, T35-T37
Reason: checkBudget must run after upsertDailyUsage so the current request's
cost is already included in the usage_daily aggregate that the budget query reads.
If checkBudget ran before upsertDailyUsage, the budget check would be off by one
request and the exceeded flag might never be set for the triggering request.

### Health endpoints require no auth — called by load balancers and orchestrators

Date: Phase 6, T38
Reason: Health probes originate from infrastructure (Kubernetes, ELB, Fly.io) that
has no concept of tenant API keys. Requiring auth would make the probes fail when
the auth subsystem itself is degraded — exactly the scenario readiness probes exist
to detect. No AuthGuard on HealthController; this is intentional and correct.

### GET /health/ready returns 503, not 200 with error body

Date: Phase 6, T38
Reason: Load balancers and orchestrators make routing decisions based on HTTP status
codes, not JSON bodies. A 200 with { status: 'degraded' } would cause the LB to
keep sending traffic to a broken instance. 503 SERVICE_UNAVAILABLE is the correct
signal to stop routing. The JSON body is included in the 503 for human debugging only.

### Health checks use Promise.allSettled — DB and Redis checked in parallel

Date: Phase 6, T38
Reason: DB and Redis are independent subsystems. Checking them sequentially would
double probe latency when both are healthy, and a slow DB check would delay reporting
a Redis failure (and vice versa). Promise.allSettled ensures both checks run
concurrently and both results are always reported regardless of individual failures.

### Analytics aggregations query usage_daily, request log queries requests table

Date: Phase 7, T39-T41
Reason: usage_daily is pre-aggregated — one row per (tenant, provider, model, date).
A SUM/GROUP BY over it is O(providers × models × days), typically tens of rows.
The same aggregation over the raw requests table would be O(total requests) — millions
of rows at scale, degrading linearly with volume. The requests table is only queried
for the paginated request log (T40), which is a bounded point-lookup (LIMIT N with
the (tenantId, createdAt DESC) index) — never an unbounded aggregation.

### Parallel COUNT+SELECT share one buildRequestWhere() to prevent filter drift

Date: Phase 7, T40
Reason: getRequests() and countRequests() must apply identical WHERE conditions or
the total count and the returned page will disagree. Both call the same private
buildRequestWhere() method — any change to filters is reflected in both queries
automatically. Never inline the WHERE conditions separately in each method.

### Weighted avg_latency_ms — weight by request count, not average of averages

Date: Phase 7, T39
Reason: usage_daily stores avg_latency_ms per (provider, model, date). Averaging
those per-day averages across days ignores the fact that days with 1000 requests
should count more than days with 10. The correct formula is:
avg = SUM(avg_latency_ms \* requests) / SUM(requests)
A plain average of daily averages is statistically wrong when request volume varies
across days. Do not change to simple mean.

### pct in cost breakdown derived from fetched rows — no third DB query

Date: Phase 7, T41
Reason: total_cost_usd is computed as SUM of by_provider rows (already fetched).
pct for each entry = row.cost_usd / total \* 100. This avoids a third DB round-trip
for a global SUM. If total is 0, pct = 0 for all rows (no division by zero).

### Prisma $queryRaw always returns Decimal as opaque object — convert with Number()

Date: Phase 7, T39-T41
Reason: Prisma wraps DECIMAL/NUMERIC columns in a Decimal object. JSON.stringify()
on a Decimal produces { "d": [...] } (the internal representation), not a plain number.
All $queryRaw results must call Number(row.field) before returning from the repository.
This applies to cost_usd, avg_latency_ms, and any other DECIMAL column.

### Prisma.sql fragments for optional $queryRaw filters — never string concatenation

Date: Phase 7, T39-T41
Reason: Concatenating user-supplied values into a SQL string creates SQL injection
vulnerabilities. Prisma.sql`AND provider = ${value}` is a tagged template that
parameterises the value safely. Prisma.empty is the zero-fragment identity — use it
when a filter is absent. Never build WHERE clauses with string interpolation.

### CostPage by_model breakdown not implemented — API only returns by_provider

Date: Phase 8, T46
Reason: GET /api/v1/analytics/cost only returns by_provider breakdown (CostByProvider[]).
There is no by_model field in the response. Both the pie chart and horizontal bar chart
on CostPage use by_provider data. The data table shows Provider | Cost | % of Total.
Model-level cost breakdown is a future task requiring a new backend endpoint
(e.g. GET /api/v1/analytics/cost/by-model) and a new repository query joining
usage_daily grouped by (provider, model). Do not attempt to derive model costs
from the existing cost endpoint — the data is not there.

### Key reveal UX: dialog swaps to KeyRevealPanel without closing

Date: Phase 8, T48
Reason: After createKey() succeeds, the Dialog stays open but its content swaps from
the name form to KeyRevealPanel. The raw key lives only in `createdKey` state. Once
the user clicks "Done", createdKey is cleared and the key is gone from the UI forever —
matching the backend which stores only the SHA-256 hash, never the raw value. Closing
the dialog via the X button or backdrop also triggers handleClose(), which calls
onCreated() to refresh the list. Never re-open or re-show the key after createdKey is null.

### StatusDot: animate-ping on active status only — pulsing errors are distracting

Date: Phase 8, T50
Reason: Tailwind's animate-ping (scale + fade loop) signals a live/healthy state.
Applying it to degraded or down would make error states look dynamic and draw the eye
in a way that implies activity rather than failure. Static colored circles for
degraded (yellow) and down (red) communicate severity without implying liveness.
Only the active (green) dot pulses.

### Dashboard polling: setInterval in useEffect, always clear on unmount

Date: Phase 8, T47-T50
Reason: Auto-refresh (RequestLogPage every 30s, ProvidersPage every 30s) uses
setInterval inside useEffect. The cleanup function always calls clearInterval()
to prevent the interval firing after the component unmounts — which would call
setState on an unmounted component and leak memory. The `cancelled` flag pattern
(for one-shot fetches) and clearInterval (for polling) serve the same purpose:
prevent stale state updates after component teardown.

### streamCompletion returns {stream, headers} — headers captured before body read

Date: Phase 8, T44
Reason: The Fetch API's Response.headers are available immediately after fetch()
resolves (once the response status line + headers are received), but reading
res.body starts consuming the stream. Headers must be captured into a plain
Record<string,string> before the async generator begins iterating the body.
If headers were accessed inside the generator (after yield calls), they would
still be readable, but capturing them upfront makes the contract clear: the
caller gets both the stream handle and all headers in one await.

### DailyCloseJob owns p95 computation, not UsageJob

Date: Sprint S2, T62
Reason: Computing p95 on every UsageJob write requires either
a full ZRANGE over the daily latency sorted set (O(N)) or a
streaming percentile structure. DailyCloseJob runs at 00:05 UTC,
reads all latency samples for the previous day, computes exact
p95, and upserts into usage_daily. Values are slightly stale
intraday but exact after close. Acceptable for analytics use cases.

### StreamService defers flushHeaders until first chunk

Date: Billing slice 2a
Reason: If SSE headers are flushed before the provider produces anything, a
provider that fails immediately can only be reported as HTTP 200 + an in-band
`{"error":true}` event, which clients and load balancers read as success.
proxy() now pulls the first chunk, and only then sets the SSE headers and
calls flushHeaders(). A failure before the first chunk sends nothing: proxy()
rethrows and the controller returns a real status (503 for
provider_unavailable) through GlobalExceptionFilter. After the first chunk the
old rule holds (status is on the wire, errors go in-band). Trade-off: time to
headers now equals time to first token, which SSE clients do not notice.
Related: proxy() always reports a StreamOutcome (success | error_before_output |
error_midstream | client_disconnected) through onComplete, exactly once, so
every stream is metered. For error_before_output onComplete runs just before
the rethrow (nothing was sent, so nothing is blocked). On client `close`
it aborts the AbortController whose signal the adapter received and never
writes to the closed response. Do not move flushHeaders() back above the
first `next()`.

### Real adapters report stream usage and end quietly on abort

Date: Billing slice 2b
Reason: Each adapter's completeStream() asks for provider usage (OpenAI
`stream_options.include_usage`, Anthropic `message_start`/`message_delta`,
Gemini `usageMetadata`), forwards the AbortSignal to the SDK, and wraps its
whole body so any SDK error, before or after the first chunk, is rethrown as
`this.mapError(err)`. That is why a provider 429 on a stream is HTTP 429, not
500. Exception: if `signal.aborted`, the generator returns without throwing
(the client already left; StreamService records client_disconnected).
Usage-only chunks (empty content, not done) are never written and never
flush headers; usage counts as `provider` only when the done chunk carries
it. See the StreamChunk doc comment. Pre-output `error` rows get costUsd 0 in
UsageJob. Do not move mapError() back out of the stream path, and do not let
usage-only chunks flush headers.

### usage_events is the billing source of truth; ids are server-generated

Date: Billing slice 3
Reason: `requests.id` used to be the client's `X-Request-Id`, so a non-UUID
value broke metering and a reused one silently dropped it (a free call).
RequestIdMiddleware now also generates `req.usageEventId` (UUID v4) and
returns it as `X-Usage-Event-Id`. It is the primary key of both the
`requests` row and the `usage_events` row and the billing idempotency key.
The client's `X-Request-Id` is still honoured and echoed, and stored in
`requests."clientRequestId"` / `usage_events.client_request_id`, but trusted
for nothing. `usage_events` (snake_case, append-only via trigger, text +
CHECK instead of enums) is written by `UsageRecorder` with
`INSERT … ON CONFLICT (id) DO NOTHING`; same id + different payload hash →
`usage_ingest_conflicts`, first write wins. The insert runs after the
response has finished (`res` 'finish'/'close'), never before; a DB error
goes to the Bull `billing-settle` queue (jobId = event id). Metered: every
request that reaches GatewayService, plus cache hits. Not metered: requests
rejected by guards or validation. The `UsageJob` → `requests`/`usage_daily`
flow is analytics only. Do not key billing on the client id, and do not
UPDATE or DELETE usage_events (tests clean up with TRUNCATE).

### Rating is telescoped integer maths inside the record transaction; versions immutable once effective

Date: Billing slice 4
Reason: `UsageRecorder.record()` is ONE interactive transaction: insert the
usage event; only if it was inserted, `UsageRater` looks up the rate-card
version effective at the event's STORED `occurred_at` (tenant card if it
prices the model in both directions, else the default card, else
`unknown_model`), locks and advances `usage_period_totals` with
`INSERT … ON CONFLICT DO UPDATE … RETURNING` (before = new − event), rates,
and inserts the append-only `usage_charges` row. A duplicate or conflict
touches nothing; a rating error rolls the event back too, so "event exists"
⇔ "event rated" (I4). Rating (`billing/rating/rating.ts`) is pure BigInt:
each line is cumulative(after) − cumulative(before) over period-to-date
tokens, with total = ceil(exactCum × (10000+m) / 1e7) and
base = floor(total × 10000 / (10000+m)), so per-event charges sum exactly to
the price of the period total in any order and markup is never negative.
Do not round per event, and do not compute base as its own ceil (that makes
the markup line go negative). Rate-card versions are immutable once
`effective_from <= now()` (trigger), except inside the transaction that
created them; new prices are a new future version via
`POST /api/v1/admin/rate-cards/:id/versions`. A version is a complete price
list, so a new version must re-list every priced model or name it in
remove_models (else 422), and must start after the card's latest version. Customer prices live only in rate cards; `model_pricing` stays COGS.

### Ledger balances are maintained by a posting trigger; LedgerService is the only writer; postings sorted by account id

Date: Billing slice 5
Reason: Overspend must be impossible even for code that bypasses the
service, so the database holds the invariants. `ledger_accounts.balance`
(BIGINT µcr, normal-side orientation; postings are + debit, − credit) is
changed ONLY by the AFTER INSERT trigger on `ledger_postings`, which locks
the account row, rejects a posting to another tenant's account, raises
`check_violation` if `balance >= min_balance` would break, then updates
balance and version. A guard trigger rejects any other UPDATE of balance
or version. Deferred constraint triggers reject at COMMIT any entry that
does not sum to 0 or has fewer than 2 postings; `journal_entries` and
`ledger_postings` are append-only. `LedgerService.post(tx | null, …)`
(`billing/ledger/`) is the only writer: it is idempotent on
`idempotency_key` (same request hash → replay, else 409), inserts the
postings of an entry in one INSERT **sorted by account id** (the trigger
locks in that order, so concurrent entries on one tenant cannot deadlock),
and maps the min_balance violation to `InsufficientCreditsError` (402) and
deadlocks/timeouts to `LedgerContentionError` (503, retryable, no silent
retry). The trigger's lock is `FOR NO KEY UPDATE`, never `FOR UPDATE`: the
posting's FK check holds `FOR KEY SHARE` on the same account row, and
`FOR UPDATE` against that deadlocks under concurrency. Tenants get a
billing account + 8 ledger accounts in the tenant-creation transaction
(`ensureTenantLedger`, idempotent; also lazily on grant and wallet reads).
Do not write balances anywhere else, do not UPDATE/DELETE journal rows
(corrections are new entries), and do not change the posting sort or the
lock mode.

### Reserve in GatewayService after routing; settle/release inside record(); fixed lock order; fail closed on unpriced models

Date: Billing slice 6a
Reason: A guard runs before validation and routing, so it cannot know the
resolved model's price; `ReservationService.reserve()` therefore runs in
`GatewayService` after routing and the adapter lookup and before the provider
call. Cache hits take no reservation. No rate-card price for the resolved
model → 422 `model_not_priced`; not enough spendable credit → 402
`insufficient_credits`; neither is sent to the provider nor metered. The
reservation is a proven upper bound (`reservationBound()`: prompt bound + the
`max_tokens` that is injected and sent, priced at current period totals,
+2 µcr) and returns `X-Credits-Reserved` / `X-Credits-Available`. Settle,
overrun, direct settle and release all happen in `SettlementService.settle()`
inside `UsageRecorder.record()`'s transaction, with the reservation's
rate-card version. The sweeper (cron → Bull `reservation-sweep`) expires
overdue held reservations. Every billing transaction locks in this order:
the tenant's ledger accounts (sorted by id, `FOR NO KEY UPDATE`) →
reservation row (`FOR UPDATE`; sweeper `SKIP LOCKED`) → budgets (slice 7) →
`usage_period_totals`. Enforcement has no off switch; existing tenants need
a grant. Do not move reservation into a guard, do not settle outside the
record transaction, and do not change the lock order.

### Synchronous credit reservation in Postgres (ADR-006); invariants are production checks

Date: Billing slice 6b
Reason: The reserve step deliberately breaks ADR-002 ("never block the hot
path with DB writes") because "overspend impossible" cannot be async; see
`docs/decisions/ADR-006-synchronous-credit-reservation.md` for the measured
cost (`npm run bench:reserve`) and why Postgres beats a Redis Lua counter
here (durability, same transaction as the ledger, DB-enforced floor). The
billing invariants (I1–I6, trial balance, reservations ↔ ledger, ledger
snapshot) live in `src/modules/billing/invariants/` as `InvariantsService`,
one method per check, returning violating rows under stable check codes
(slice 9 reconciliation stores them; never rename a code). Proof lives in
`npm run test:concurrency` (not in `test:int` or CI). Do not move the
reservation to Redis, and do not copy the invariant SQL into tests: call
the service.

### Demo tenants are the only purgeable tenants; purge is one SQL function

Date: Public demo
Reason: The public demo (`src/modules/demo`, `DEMO_MODE`) creates a throwaway
tenant per visitor and must delete it after `DEMO_RETENTION_HOURS`, but the
billing tables are append-only (D14). `tenants."isDemo"` is set at insert and
immutable (trigger). `demo_purge_tenant(id)` deletes the tenant and every row
it owns in one statement; the append-only / no-delete triggers allow a DELETE
only when the transaction-local setting `llmgw.demo_purge_tenant` names that
tenant AND it is a demo tenant, so real tenants keep full append-only
guarantees even against a forged setting. Removing a whole tenant leaves the
per-entry/account/tenant invariants nothing to disagree with. A new table that
references `tenants` must be added to `demo_purge_tenant()` (the demo
integration test fails until it is). Demo caps live in Postgres
(`demo_sessions`, salted IP hashes), not Redis (free Redis may be wiped).
`DemoLimitsGuard` (after AuthGuard, before RateLimitGuard) enforces the model
allowlist and clamps max_tokens; the Gemini adapter sends max_tokens as
`maxOutputTokens`, so the clamp bounds output as well as the reservation.

### MCP server: stateless HTTP in the app; every tools/call audited fail-closed; budget writes are scope-gated and HMAC-confirmed

Date: MCP server
Reason: `POST /mcp` (src/modules/mcp, ADR-007, contract docs/plans/mcp.md)
exposes six tools to MCP clients for the tenant of the API key that
authenticated (AuthGuard first; no tool takes an identity argument; input
schemas are strict). Each request builds a fresh `McpServer` + stateless
`StreamableHTTPServerTransport`. `tools/call` goes through our own
`CallToolRequestSchema` handler so `McpToolRunner` validates input itself
(bad input and unknown tools are audited `invalid_input`) and writes exactly
one `mcp_tool_calls` row per call; if that insert fails the call fails
(`internal_error`). Tool errors are `isError: true` with ONLY a JSON text item
`{"error":{code,message}}`, never `structuredContent` (the SDK client
validates it against outputSchema and throws). `mcp_tool_calls` is
append-only; DELETE only via `demo_purge_tenant()` (no cascade exception, so
deleting a real tenant with audit rows fails, like usage_events). The limit
is 60 JSON-RPC messages a minute per key (`tenant:{id}:mcp:rl:{apiKeyId}`; a
batch of n costs n via the Lua script's optional cost argument), and a batch
over 10 messages is HTTP 400 (unaudited, costs 1). Over the limit a tools/call
gets an audited `rate_limited` result only up to 2× the limit
(`...:mcp:rlover:...`); beyond that the POST is HTTP 429 with no audit row and
one deduplicated warning per window (`...:mcp:rlwarn:...`). Anything else over
the limit is HTTP 429.
`set_budget` is two-step: the dry run returns an HMAC token over the
base64url payload `{v, tenantId, apiKeyId, proposed, previous, nonce, exp}`;
apply checks signature → exp → binding → nonce `SET NX EX 600` → CAS
`IS NOT DISTINCT FROM previous` in one transaction with the audit row, then
recomputes the budget-exceeded flag (SET or DEL). It needs the `budget:write`
key scope, read from the DB at call time (not the auth cache), a non-demo
tenant and `MCP_CONFIRM_SECRET`. `simulate_route` and the proxy share the
pure `decideRoute()` (router/route-decision.ts). Do not use McpServer's
built-in tools/call handler, do not put structuredContent on errors, do not
read scopes from AuthContext, do not let the audit insert fail open, and do
not count POSTs instead of messages or drop the audit ceiling (both bound
audit writes on a public deployment).

## Current Phase

V1 COMPLETE (T01–T56). V2 IN PROGRESS.

### Task progress

Phase 0: COMPLETE (T01–T06)
Phase 1: COMPLETE (T07–T11)
Phase 2: COMPLETE (T12–T18)
Phase 3: COMPLETE (T19–T23)
Phase 4: COMPLETE (T24–T28)
Phase 5: COMPLETE (T29–T33)
Phase 6: COMPLETE (T34–T38)
Phase 7: COMPLETE (T39–T42)
Phase 8: COMPLETE (T43–T50)
Phase 9: COMPLETE (T51–T56)
Sprint S1: COMPLETE (T57–T59) — V1 gap fixes
Sprint S2: IN PROGRESS (T60–T66) — Deep observability — T60 ✅, T61 ✅, T62 ✅
Sprint S3: PLANNED (T67–T73) — Budget intelligence
Sprint S4: PLANNED (T74–T81) — AI control plane
Sprint S5: PLANNED (T82–T86) — Semantic cache

---

## Deployment

The AWS deployment (Elastic Beanstalk, RDS, ElastiCache, S3) was retired in December 2026 and its account deleted. The public demo runs on free tiers: API on Render (Docker, `render.yaml`, auto-deploys from main), Redis on Render Key Value, Postgres on Neon, dashboard on Vercel. See docs/deploy.md. There is no deploy workflow in GitHub Actions; the container runs `prisma migrate deploy` at start (`scripts/start-prod.sh`).
