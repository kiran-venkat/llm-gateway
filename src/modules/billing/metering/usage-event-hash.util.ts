import { createHash } from 'crypto';
import { UsageEvent } from './usage-event.types';

/**
 * The fixed field set that identifies an event's payload. Every field of
 * UsageEvent, and nothing the DB adds (received_at, clock_skew_clamped,
 * payload_hash). The type check below fails to compile if a field is added
 * to UsageEvent without being added here.
 */
export const HASHED_USAGE_EVENT_FIELDS = [
  'apiKeyId',
  'cacheHit',
  'clientRequestId',
  'completedAt',
  'completionTokens',
  'id',
  'model',
  'occurredAt',
  'outcome',
  'promptTokens',
  'provider',
  'providerCostUsdMicros',
  'requestedModel',
  'stream',
  'tenantId',
  'usageSource',
] as const satisfies readonly (keyof UsageEvent)[];

type UnhashedField = Exclude<
  keyof UsageEvent,
  (typeof HASHED_USAGE_EVENT_FIELDS)[number]
>;
// Compile-time guard: every UsageEvent field is hashed.
const allFieldsHashed: [UnhashedField] extends [never] ? true : false = true;
void allFieldsHashed;

const TIMESTAMP_FIELDS: ReadonlySet<string> = new Set([
  'occurredAt',
  'completedAt',
]);

type CanonicalValue = string | number | boolean | null;

/**
 * Canonical JSON of an event: the fixed field set only, keys sorted,
 * timestamps normalised to ISO-8601 UTC with milliseconds, a missing
 * clientRequestId as null. Equal events give byte-equal output whatever
 * their key order or extra properties.
 */
export function canonicalUsageEventJson(event: UsageEvent): string {
  const canonical: Record<string, CanonicalValue> = {};
  for (const field of [...HASHED_USAGE_EVENT_FIELDS].sort()) {
    const value = event[field] as CanonicalValue | undefined;
    canonical[field] =
      value === undefined || value === null
        ? null
        : TIMESTAMP_FIELDS.has(field)
          ? new Date(value as string).toISOString()
          : value;
  }
  return JSON.stringify(canonical);
}

/** SHA-256 (hex) of canonicalUsageEventJson(event): usage_events.payload_hash. */
export function usageEventPayloadHash(event: UsageEvent): string {
  return createHash('sha256')
    .update(canonicalUsageEventJson(event))
    .digest('hex');
}
