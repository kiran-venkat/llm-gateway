# ADR-007: MCP Server as Stateless Streamable HTTP, With HMAC-Confirmed, Scope-Gated Budget Writes

**Status:** Accepted  
**Date:** 2026-12-26  
**Deciders:** Core team (MCP server; contract in [docs/plans/mcp.md](../plans/mcp.md))

## Context

Operators want to ask an assistant (Claude Code, Claude Desktop, any MCP
client) about a tenant's usage, cost, budget and routing, and to change the
monthly budget without opening the dashboard. The Model Context Protocol is
the standard way to give a model tools. Four questions had to be settled:

1. Where does the server run, and over which transport?
2. How is the one write (the budget) protected against a model acting on its
   own, against replay and against a race with another change?
3. What happens when the audit trail cannot be written?
4. Who may write at all?

## Decision 1: stateless Streamable HTTP inside the Nest app, not a stdio process

`POST /mcp` is a Nest controller. Each request gets a fresh `McpServer` and a
`StreamableHTTPServerTransport` with `sessionIdGenerator: undefined` and JSON
responses, closed when the response closes. `GET` and `DELETE` return 405
(there are no sessions to stream to or end).

**Why not a separate stdio process** (an `npx llm-gateway-mcp` binary that
calls the REST API)?

- **Auth and isolation for free.** The existing `AuthGuard` runs first, so a
  tenant API key is the credential and `AuthContext.tenantId` is the only
  source of identity. A stdio binary would need its own credential handling
  and would only reach the REST API, so it could not reuse the router's
  decision code or the budget services.
- **One deployable.** No second artefact to version, ship and configure. The
  MCP code reuses the analytics, budget, router and rate-limit services
  in-process instead of duplicating queries.
- **Remote clients.** Claude Code and the Inspector connect over HTTP
  directly; Claude Desktop uses `mcp-remote`. A stdio server only serves the
  machine it runs on.
- **Stateless scales horizontally.** No session affinity, nothing in memory
  between requests; any instance can answer any request.

Trade-offs: no server-initiated notifications (`listChanged`, progress), which
none of these tools need, and a new server object per request (cheap next
to the DB queries: it only registers six tools).

`tools/call` is dispatched through `server.server.setRequestHandler(CallToolRequestSchema, …)`
rather than `McpServer`'s built-in handler. The built-in one validates input
before our code runs and answers bad input with an unaudited plain-text
error; the contract needs every call audited, including invalid input and
unknown tool names. `registerTool` still publishes accurate, strict JSON
schemas through `tools/list`, and our wrapper validates with the same zod
schemas. Tool errors carry no `structuredContent` (the SDK client validates it
against `outputSchema` and would throw), only a JSON text item.

## Decision 2: HMAC-signed confirm token, not server-side pending state

`set_budget` without a token is a dry run: it changes nothing and returns
the projected status and a token. Calling again with the same value and the
token applies it. The token is
`base64url(payload) "." base64url(HMAC-SHA256(MCP_CONFIRM_SECRET, payloadB64))`,
payload `{v:1, tenantId, apiKeyId, proposed, previous, nonce, exp=now+300}`.

Verification order: signature (timing-safe; anything malformed is
`confirm_invalid`) → expiry → binding to the caller's tenant, key and the
requested value → single use (`SET tenant:{id}:mcp:confirm:{nonce} 1 NX EX 600`)
→ compare-and-set
`UPDATE tenants … WHERE monthlyBudgetUsd IS NOT DISTINCT FROM previous`,
in one transaction with the audit insert. 0 rows → `budget_changed`.

**Why not store pending changes server-side** (a `pending_budget_changes` row
or a Redis hash keyed by an id)?

- **Stateless stays stateless.** The dry run writes nothing but its audit
  row; nothing to expire, sweep or replicate.
- **The token carries what the CAS needs.** `previous` in the signed payload
  is the value the user saw, so the apply step can compare-and-set against
  it without trusting the client. A change made in between (admin PATCH,
  another MCP call) makes the CAS miss instead of being silently overwritten.
- **The only state is the nonce**, a 600 s Redis key (longer than the 300 s
  token life), which is what makes the token single-use. If Redis lost the
  nonce within the token's 5 minutes, a replay would reach the CAS, which
  misses because the first use already moved the budget away from
  `previous`, unless the budget has since been set back to exactly
  `previous` (then the replay re-applies the same approved value).

The two steps exist for the human, not for security: a model has to show the
change and come back. Binding the token to the value means a model cannot get
approval for $50 and apply $5,000.

## Decision 3: audit fail-closed

Every authenticated `tools/call` writes exactly one `mcp_tool_calls` row
(tool, redacted args, outcome, error code, duration, request id). If that
insert fails, the call returns `internal_error`: an action we cannot record
is an action we do not take. For `set_budget` the audit row and the budget
update share one transaction, so "budget changed" ⇔ "audited".

The table is append-only by trigger. DELETE is allowed only through the demo
purge path (`llmgw.demo_purge_tenant` + `isDemo`), the same stance as
`usage_events`: deleting a real tenant with audit rows is rejected, and a
forged purge setting does not help for a non-demo tenant. Args are redacted
(`confirmToken` → `"[redacted]"`, strings truncated to 256 characters, depth
capped, characters Postgres `jsonb` rejects replaced).

Trade-off: an audit-table outage turns read tools off too. That is the point
of fail-closed; the reads are conveniences, not the hot path.

**Bounded audit writes.** The deployment is public (demo visitors get keys)
and the DB is a small Neon instance, so "audit every call" must not become a
write amplifier. Three rules keep it bounded:

- The per-key limit counts every JSON-RPC message (60 a minute), not every
  POST: a batch of n costs n, atomically in the same Lua script (an optional
  cost argument; RPM/TPM callers are unchanged). Without it, one POST could
  carry the SDK's maximum of 100 `tools/call`s for one slot.
- A batch may hold at most 10 messages; a larger one is refused with HTTP 400
  before anything runs, unaudited, and costs 1.
- Over the limit, `tools/call`s keep their audited `rate_limited` result only
  up to 2× the limit (a second window, `tenant:{id}:mcp:rlover:{apiKeyId}`).
  Beyond that ceiling the whole POST is a plain HTTP 429 with no audit row
  and one deduplicated warning per key per window
  (`tenant:{id}:mcp:rlwarn:{apiKeyId}`). So a flood costs at most about 120
  audit rows per key per minute, and no tool runs for any unaudited call.

## Decision 4: scope-gated writes

`api_keys.scopes text[] default '{}'`. The admin create-key endpoint (behind
`AdminGuard`) accepts `scopes` from the allowlist `['budget:write']`; tenant
keys cannot grant themselves scopes. `set_budget` requires `budget:write` on
**both** steps, so a key without it never receives a token. The scope is read
from the DB at call time, not from the 300 s auth cache, so revoking it takes
effect immediately. Demo tenants are always refused. With no
`MCP_CONFIRM_SECRET` the server still boots and every write is
`writes_disabled`.

Default deny: existing keys have no scopes, so turning on MCP gives every
current key read access to its own tenant and nothing more.

## Consequences

- After a successful apply the budget-exceeded Redis flag is recomputed and
  set or deleted, so enforcement reflects a raised or lowered budget straight
  away (it is otherwise only set by `UsageJob` after a request).
- `RouterService.resolve()` was split into a pure `decideRoute()` plus a
  fact-loading loop (`explain()`), used by both the proxy and
  `simulate_route`. Same queries in the same order; the router tests are
  unchanged.
- MCP has its own per-key limit (60 JSON-RPC messages a minute, batches of
  at most 10, audit ceiling at 2×), separate from the provider RPM/TPM
  limits, through the same Lua sliding window.
- The migration starts with `SET lock_timeout = '5s'`: on a busy DB it fails
  as a whole instead of queueing application queries behind its locks. Retry
  with `prisma migrate resolve --rolled-back 20261226120000_mcp_server`, then
  deploy again.
- New env var `MCP_CONFIRM_SECRET` (optional, ≥32 characters). Rotating it
  invalidates outstanding tokens, which only costs a new dry run.

## Residual risks (accepted)

- **Budget-flag race.** A `UsageJob` that read the old budget can `SET`
  `budget:exceeded` just after `set_budget` cleared it, leaving the tenant
  blocked until the next budget change or month end (admin PATCH of the
  budget never refreshes the flag either; pre-existing).
- The confirm nonce is spent before the compare-and-set, so a DB error during
  apply means running the dry run again.
- If Redis is down the limiter throws: a `tools/call` gets HTTP 500 and no
  audit row (fail closed: no tool runs).

## Affected modules

- `src/modules/mcp/` (new): controller, service (rate limit + transport),
  server factory, tool runner (validation, error shape, audit), tools,
  confirm-token and redaction utilities.
- `src/modules/router/route-decision.ts` (new), `router.service.ts`.
- `src/modules/usage/budget-checker.service.ts` (`classifyBudget`,
  `getBudgetSnapshot`), `budget-flag.service.ts` (new).
- `src/modules/api-keys/` (scopes), `src/modules/analytics/` (input/output
  tokens, cache counters), `src/modules/cache/cache.service.ts`
  (`getCounters`), `src/modules/rate-limit/rate-limit.service.ts`
  (`hitSlidingWindow`, with a cost) and `sliding-window.lua` (optional cost
  argument, default 1).
- Migration `20261226120000_mcp_server`: `api_keys.scopes`, `mcp_tool_calls`
  + append-only trigger, `demo_purge_tenant()` updated.
