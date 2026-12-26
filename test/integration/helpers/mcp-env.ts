/**
 * Import this FIRST in an MCP spec, before anything that loads AppModule.
 *
 * ConfigModule snapshots and validates process.env when AppModule is
 * imported, so the confirm-token secret has to be in place before that. The
 * value is a known test secret (more than 32 bytes, as the contract asks), so
 * the contract tests can mint and forge confirm tokens. Jest gives every test
 * file its own copy of process.env, so other spec files are not affected.
 */
export const TEST_MCP_CONFIRM_SECRET =
  'mcp-contract-test-secret-not-real-0123456789-abcdefghij';

process.env.MCP_CONFIRM_SECRET = TEST_MCP_CONFIRM_SECRET;
