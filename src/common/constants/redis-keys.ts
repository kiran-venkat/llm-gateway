/** Redis key prefix for auth context entries, keyed by SHA-256 hash of the raw API key. */
export const AUTH_CACHE_PREFIX = 'auth:hash:';

/** Auth cache TTL in seconds (5 minutes). Revoked keys stop working within this window. */
export const AUTH_CACHE_TTL_SECONDS = 300;

/**
 * Budget-exceeded flag read by RateLimitGuard (402 when set) and set by
 * UsageJob with TTL = secondsUntilEndOfMonth(). Both of those still spell the
 * key inline; this helper must produce the identical string
 * (redis-keys.spec.ts pins it).
 */
export function budgetExceededKey(tenantId: string): string {
  return `tenant:${tenantId}:budget:exceeded`;
}
