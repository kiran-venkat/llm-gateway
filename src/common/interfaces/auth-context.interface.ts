import { RateLimitResult } from './rate-limit-result.interface';
import { RoutingDecision } from './routing-decision.interface';

/**
 * Resolved and validated identity attached to every authenticated request.
 * Written by AuthGuard onto request.tenant; read by downstream
 * controllers via the @CurrentTenant() decorator (wired in a later task).
 */
export interface AuthContext {
  tenantId: string;
  apiKeyId: string;
  plan: string;
  /** Present (true) only for public demo tenants (DemoLimitsGuard). */
  isDemo?: true;
  /** The key's expires_at (ISO), present only for expiring keys. Checked on auth-cache hits. */
  keyExpiresAt?: string;
}

// Augment Express's Request so that req.tenant is typed and known to TypeScript.
// Without this, strict mode rejects req['tenant'] = ... on the standard Request type.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      tenant?: AuthContext;
      /** Set by RequestIdMiddleware before any guard or handler runs. */
      requestId: string;
      /**
       * Set by RequestIdMiddleware: server-generated UUID, the id of this
       * request's `requests` and `usage_events` rows. Never client-supplied.
       */
      usageEventId: string;
      /** The client's X-Request-Id (max 128 chars), if it sent one. Untrusted. */
      clientRequestId?: string;
      /** Set by RateLimitGuard after RPM check passes; used for response headers in T27. */
      rateLimit?: RateLimitResult;
      /** Set by CacheInterceptor after routing resolution; reused by GatewayService. */
      routingDecision?: RoutingDecision;
      /** Set by CacheInterceptor on cache miss; used by CacheJob in T31. */
      cacheKey?: string;
    }
  }
}
