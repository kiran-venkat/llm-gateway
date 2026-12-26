/** The only API key scope today: lets the MCP `set_budget` tool apply changes. */
export const SCOPE_BUDGET_WRITE = 'budget:write';

/** Scopes the admin create-key endpoint accepts (allowlist). */
export const API_KEY_SCOPES = [SCOPE_BUDGET_WRITE] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** Server name announced in the MCP initialize result. */
export const MCP_SERVER_NAME = 'llm-gateway';

/** MCP requests per minute per API key (Redis sliding window). */
export const MCP_RATE_LIMIT_PER_MINUTE = 60;
export const MCP_RATE_LIMIT_WINDOW_MS = 60_000;

/** Lifetime of a set_budget confirm token, in seconds. */
export const CONFIRM_TOKEN_TTL_SECONDS = 300;

/** How long a used confirm-token nonce is remembered (> the token lifetime). */
export const CONFIRM_NONCE_TTL_SECONDS = 600;

export function mcpRateLimitKey(tenantId: string, apiKeyId: string): string {
  return `tenant:${tenantId}:mcp:rl:${apiKeyId}`;
}

export function mcpConfirmNonceKey(tenantId: string, nonce: string): string {
  return `tenant:${tenantId}:mcp:confirm:${nonce}`;
}

/** Longest request id stored in mcp_tool_calls.request_id (client-supplied X-Request-Id). */
export const AUDIT_REQUEST_ID_MAX_LENGTH = 128;

/** mcp_tool_calls.tool is VARCHAR(64). */
export const AUDIT_TOOL_NAME_MAX_LENGTH = 64;
