import {
  canonicalUsageEventJson,
  HASHED_USAGE_EVENT_FIELDS,
  usageEventPayloadHash,
} from './usage-event-hash.util';
import { UsageEvent } from './usage-event.types';

const EVENT: UsageEvent = {
  id: '0b6f8a4e-9c1d-4c55-8f0e-5a7d2b3c4d5e',
  tenantId: '11111111-1111-4111-8111-111111111111',
  apiKeyId: '22222222-2222-4222-8222-222222222222',
  clientRequestId: 'not-a-uuid',
  provider: 'mock',
  model: 'mock-small',
  requestedModel: 'mock-small',
  stream: true,
  cacheHit: false,
  outcome: 'provider_error_midstream',
  promptTokens: 12,
  completionTokens: 4,
  usageSource: 'estimated',
  occurredAt: '2026-12-19T10:00:00.000Z',
  completedAt: '2026-12-19T10:00:01.250Z',
  providerCostUsdMicros: 20,
};

describe('usage event canonical hash', () => {
  it('is a 64-char lowercase hex SHA-256', () => {
    expect(usageEventPayloadHash(EVENT)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not depend on key order', () => {
    const reversed = Object.fromEntries(
      Object.entries(EVENT).reverse(),
    ) as unknown as UsageEvent;
    expect(Object.keys(reversed)[0]).not.toBe(Object.keys(EVENT)[0]);
    expect(usageEventPayloadHash(reversed)).toBe(usageEventPayloadHash(EVENT));
  });

  it('emits keys sorted', () => {
    const keys = Object.keys(
      JSON.parse(canonicalUsageEventJson(EVENT)) as object,
    );
    expect(keys).toEqual([...keys].sort());
    expect(keys).toHaveLength(HASHED_USAGE_EVENT_FIELDS.length);
  });

  const changes: Array<[keyof UsageEvent, unknown]> = [
    ['id', '0b6f8a4e-9c1d-4c55-8f0e-5a7d2b3c4d5f'],
    ['tenantId', '33333333-3333-4333-8333-333333333333'],
    ['apiKeyId', '44444444-4444-4444-8444-444444444444'],
    ['clientRequestId', null],
    ['provider', 'openai'],
    ['model', 'mock-large'],
    ['requestedModel', 'other'],
    ['stream', false],
    ['cacheHit', true],
    ['outcome', 'success'],
    ['promptTokens', 13],
    ['completionTokens', 5],
    ['usageSource', 'provider'],
    ['occurredAt', '2026-12-19T10:00:00.001Z'],
    ['completedAt', '2026-12-19T10:00:01.251Z'],
    ['providerCostUsdMicros', 21],
  ];

  it('covers every hashed field in the change table', () => {
    expect(changes.map(([f]) => f).sort()).toEqual(
      [...HASHED_USAGE_EVENT_FIELDS].sort(),
    );
  });

  it.each(changes)('changing %s changes the hash', (field, value) => {
    const changed = { ...EVENT, [field]: value } as UsageEvent;
    expect(usageEventPayloadHash(changed)).not.toBe(
      usageEventPayloadHash(EVENT),
    );
  });

  it('ignores fields outside the fixed set (received_at, clock_skew_clamped, extras)', () => {
    const withDbFields = {
      ...EVENT,
      receivedAt: '2030-01-01T00:00:00.000Z',
      clockSkewClamped: true,
      payloadHash: 'x',
    } as unknown as UsageEvent;
    expect(usageEventPayloadHash(withDbFields)).toBe(
      usageEventPayloadHash(EVENT),
    );
  });

  it('normalises equivalent timestamps and treats a missing clientRequestId as null', () => {
    const sameInstant = {
      ...EVENT,
      occurredAt: '2026-12-19T15:30:00+05:30',
    };
    expect(usageEventPayloadHash(sameInstant)).toBe(
      usageEventPayloadHash(EVENT),
    );

    const nullId = { ...EVENT, clientRequestId: null };
    const missingId = { ...EVENT } as Partial<UsageEvent>;
    delete missingId.clientRequestId;
    expect(usageEventPayloadHash(missingId as UsageEvent)).toBe(
      usageEventPayloadHash(nullId),
    );
  });

  it('survives a JSON round trip (the billing-settle job payload)', () => {
    const roundTripped = JSON.parse(JSON.stringify(EVENT)) as UsageEvent;
    expect(usageEventPayloadHash(roundTripped)).toBe(
      usageEventPayloadHash(EVENT),
    );
  });
});
