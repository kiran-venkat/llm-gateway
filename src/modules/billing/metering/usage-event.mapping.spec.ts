import { StreamOutcome } from '../../stream/stream.service';
import {
  buildUsageEvent,
  cacheHitTokens,
  preOutputFailureTokens,
  STREAM_OUTCOME_TO_USAGE_OUTCOME,
  streamTokens,
  toUsdMicros,
} from './usage-event.mapping';
import { USAGE_OUTCOMES } from './usage-event.types';

function outcome(overrides: Partial<StreamOutcome> = {}): StreamOutcome {
  return {
    outcome: 'success',
    usage: { promptTokens: 7, completionTokens: 3 },
    usageSource: 'provider',
    content: 'abc',
    chunkCount: 1,
    firstChunkMs: 1,
    totalMs: 2,
    ...overrides,
  };
}

describe('usage event mapping', () => {
  it('maps every stream outcome to a usage outcome', () => {
    expect(STREAM_OUTCOME_TO_USAGE_OUTCOME).toEqual({
      success: 'success',
      error_before_output: 'provider_error_before_output',
      error_midstream: 'provider_error_midstream',
      client_disconnected: 'client_disconnected',
    });
    for (const value of Object.values(STREAM_OUTCOME_TO_USAGE_OUTCOME)) {
      expect(USAGE_OUTCOMES).toContain(value);
    }
  });

  it('stream tokens keep StreamOutcome usage and source', () => {
    expect(streamTokens(outcome({ usageSource: 'estimated' }))).toEqual({
      promptTokens: 7,
      completionTokens: 3,
      usageSource: 'estimated',
    });
  });

  it('a 0-token stream outcome has source none', () => {
    expect(
      streamTokens(
        outcome({
          outcome: 'error_before_output',
          usage: { promptTokens: 0, completionTokens: 0 },
          usageSource: 'estimated',
        }),
      ).usageSource,
    ).toBe('none');
  });

  it('pre-output failure: estimate → estimated, no estimate → none', () => {
    expect(preOutputFailureTokens(9)).toEqual({
      promptTokens: 9,
      completionTokens: 0,
      usageSource: 'estimated',
    });
    expect(preOutputFailureTokens(0)).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      usageSource: 'none',
    });
  });

  it('cache hit: cached usage → provider; missing or bad → none', () => {
    expect(cacheHitTokens({ promptTokens: 4, completionTokens: 2 })).toEqual({
      promptTokens: 4,
      completionTokens: 2,
      usageSource: 'provider',
    });
    expect(cacheHitTokens({})).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      usageSource: 'none',
    });
    expect(
      cacheHitTokens({ promptTokens: -1, completionTokens: 2 }).usageSource,
    ).toBe('none');
  });

  it('toUsdMicros rounds float USD and maps unknown/negative to 0', () => {
    expect(toUsdMicros(0.00005)).toBe(50);
    expect(toUsdMicros(0.0000004)).toBe(0);
    expect(toUsdMicros(0.0000006)).toBe(1);
    expect(toUsdMicros(1.2345678)).toBe(1_234_568);
    expect(toUsdMicros(0)).toBe(0);
    expect(toUsdMicros(-1)).toBe(0);
    expect(toUsdMicros(Number.NaN)).toBe(0);
  });

  it('buildUsageEvent clips request strings to column widths and serialises dates', () => {
    const event = buildUsageEvent({
      id: 'e',
      tenantId: 't',
      apiKeyId: 'k',
      clientRequestId: 'c'.repeat(300),
      provider: 'p'.repeat(80),
      model: 'm'.repeat(150),
      requestedModel: 'r'.repeat(150),
      stream: false,
      cacheHit: false,
      outcome: 'success',
      promptTokens: 1,
      completionTokens: 1,
      usageSource: 'provider',
      occurredAt: new Date('2026-12-19T10:00:00Z'),
      completedAt: new Date('2026-12-19T10:00:02Z'),
      providerCostUsdMicros: 0,
    });
    expect(event.clientRequestId).toHaveLength(128);
    expect(event.provider).toHaveLength(50);
    expect(event.model).toHaveLength(100);
    expect(event.requestedModel).toHaveLength(100);
    expect(event.occurredAt).toBe('2026-12-19T10:00:00.000Z');
    expect(event.completedAt).toBe('2026-12-19T10:00:02.000Z');
  });

  it('buildUsageEvent: no client id → null', () => {
    const event = buildUsageEvent({
      id: 'e',
      tenantId: 't',
      apiKeyId: 'k',
      provider: 'mock',
      model: 'm',
      requestedModel: 'm',
      stream: false,
      cacheHit: true,
      outcome: 'cache_hit',
      promptTokens: 0,
      completionTokens: 0,
      usageSource: 'none',
      occurredAt: new Date(),
      providerCostUsdMicros: 0,
    });
    expect(event.clientRequestId).toBeNull();
  });
});
