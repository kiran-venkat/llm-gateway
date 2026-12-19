/** How a metered gateway request ended. Stored in usage_events.outcome. */
export const USAGE_OUTCOMES = [
  'success',
  'provider_error_before_output',
  'provider_error_midstream',
  'client_disconnected',
  'cache_hit',
] as const;
export type UsageOutcome = (typeof USAGE_OUTCOMES)[number];

/**
 * Where the token counts came from: the provider's own report, the
 * gateway's chars/4 estimate, or nowhere (0 tokens, no provider call).
 */
export const USAGE_EVENT_SOURCES = ['provider', 'estimated', 'none'] as const;
export type UsageEventSource = (typeof USAGE_EVENT_SOURCES)[number];

/**
 * One metered gateway request, as handed to UsageRecorder. JSON-safe (it is
 * also the `billing-settle` job payload), so timestamps are ISO-8601 strings.
 * Every field is part of the payload hash.
 */
export interface UsageEvent {
  /** Server-generated usageEventId (RequestIdMiddleware). Idempotency key. */
  id: string;
  tenantId: string;
  apiKeyId: string;
  /** The client's X-Request-Id, if any. Stored, trusted for nothing. */
  clientRequestId: string | null;
  provider: string;
  model: string;
  requestedModel: string;
  stream: boolean;
  cacheHit: boolean;
  outcome: UsageOutcome;
  promptTokens: number;
  completionTokens: number;
  usageSource: UsageEventSource;
  /** Call start, gateway clock (ISO-8601). Clamped by the DB if > 5 min ahead. */
  occurredAt: string;
  /** When the outcome was known, gateway clock (ISO-8601). */
  completedAt: string;
  /** Provider cost (COGS) in micro-USD, rounded; 0 when no price is known. */
  providerCostUsdMicros: number;
}

/** What record() did with an event. */
export type RecordResult = 'inserted' | 'duplicate' | 'conflict';
