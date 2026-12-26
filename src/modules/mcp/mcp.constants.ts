/** The only API key scope today: lets the MCP `set_budget` tool apply changes. */
export const SCOPE_BUDGET_WRITE = 'budget:write';

/** Scopes the admin create-key endpoint accepts (allowlist). */
export const API_KEY_SCOPES = [SCOPE_BUDGET_WRITE] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** Server name announced in the MCP initialize result. */
export const MCP_SERVER_NAME = 'llm-gateway';

/**
 * MCP JSON-RPC messages per minute per API key (Redis sliding window). Every
 * message in a POST counts: a single message costs 1, a batch of n costs n.
 */
export const MCP_RATE_LIMIT_PER_MINUTE = 60;
export const MCP_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * Audit ceiling, as a multiple of the limit. Over the limit, tools/call
 * messages up to this multiple (61–120 a minute) get an audited rate_limited
 * tool error; beyond it the whole POST gets HTTP 429 with no audit row, so
 * audit writes stay bounded (about 120 rows per key per minute).
 */
export const MCP_AUDIT_CEILING_FACTOR = 2;

/**
 * Largest JSON-RPC batch accepted. A larger batch gets HTTP 400 with a
 * JSON-RPC error, is not audited, and costs 1 against the limit.
 */
export const MCP_MAX_BATCH_MESSAGES = 10;

/** Lifetime of a set_budget confirm token, in seconds. */
export const CONFIRM_TOKEN_TTL_SECONDS = 300;

/** How long a used confirm-token nonce is remembered (> the token lifetime). */
export const CONFIRM_NONCE_TTL_SECONDS = 600;

export function mcpRateLimitKey(tenantId: string, apiKeyId: string): string {
  return `tenant:${tenantId}:mcp:rl:${apiKeyId}`;
}

/** Over-the-limit tools/call messages that were still audited (the audit band). */
export function mcpRateLimitOverflowKey(
  tenantId: string,
  apiKeyId: string,
): string {
  return `tenant:${tenantId}:mcp:rlover:${apiKeyId}`;
}

/** Set once per window when a key passes the audit ceiling (one warning log). */
export function mcpRateLimitWarnKey(
  tenantId: string,
  apiKeyId: string,
): string {
  return `tenant:${tenantId}:mcp:rlwarn:${apiKeyId}`;
}

export function mcpConfirmNonceKey(tenantId: string, nonce: string): string {
  return `tenant:${tenantId}:mcp:confirm:${nonce}`;
}

/** Longest request id stored in mcp_tool_calls.request_id (client-supplied X-Request-Id). */
export const AUDIT_REQUEST_ID_MAX_LENGTH = 128;

/** mcp_tool_calls.tool is VARCHAR(64). */
export const AUDIT_TOOL_NAME_MAX_LENGTH = 64;
