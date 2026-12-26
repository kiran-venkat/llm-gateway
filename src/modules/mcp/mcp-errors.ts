/**
 * Tool-level error codes (docs/plans/mcp.md, "Errors"). A tool that fails
 * returns `isError: true`, no structuredContent, and one text item holding
 * `{"error":{"code","message"}}` (toolErrorResult).
 * Never rename a code: MCP clients and the contract tests match on them.
 */
export const MCP_ERROR_CODES = [
  'invalid_input',
  'forbidden',
  'writes_disabled',
  'confirm_invalid',
  'confirm_expired',
  'confirm_replayed',
  'budget_changed',
  'no_route',
  'rate_limited',
  'internal_error',
] as const;

export type McpErrorCode = (typeof MCP_ERROR_CODES)[number];

/**
 * Typed domain error thrown by tool handlers. The tool runner turns it into a
 * tool error result with the same code; any other thrown value becomes
 * `internal_error` with a generic message (no stack, SQL or internals).
 */
export class McpToolError extends Error {
  constructor(
    readonly code: McpErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'McpToolError';
  }
}
