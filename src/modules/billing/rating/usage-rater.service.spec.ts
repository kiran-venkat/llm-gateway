import { UsageEvent } from '../metering/usage-event.types';
import { DbClient } from '../db-client';
import { EffectivePrice, RateCardRepository } from './rate-card.repository';
import { UsageChargesRepository } from './usage-charges.repository';
import { UsageRater } from './usage-rater.service';

const EVENT: UsageEvent = {
  id: '0b6f8a4e-9c1d-4c55-8f0e-5a7d2b3c4d5e',
  tenantId: '11111111-1111-4111-8111-111111111111',
  apiKeyId: '22222222-2222-4222-8222-222222222222',
  clientRequestId: null,
  provider: 'mock',
  model: 'mock-small',
  requestedModel: 'mock-small',
  stream: false,
  cacheHit: false,
  outcome: 'success',
  promptTokens: 10,
  completionTokens: 4,
  usageSource: 'provider',
  occurredAt: '2026-12-19T10:00:00.000Z',
  completedAt: '2026-12-19T10:00:00.100Z',
  providerCostUsdMicros: 7,
};
const STORED_AT = new Date('2026-11-30T23:59:59.000Z');
const PRICE: EffectivePrice = {
  rateCardId: 'card',
  versionId: 'version-1',
  version: 1,
  effectiveFrom: new Date('2026-01-01T00:00:00Z'),
  isDefault: true,
  markupBps: 2000,
  input: [{ startTokens: 0n, ucrPer1k: 500_000n }],
  output: [{ startTokens: 0n, ucrPer1k: 1_500_000n }],
};
const DB = {} as DbClient;

describe('UsageRater', () => {
  let rateCards: { findEffective: jest.Mock };
  let charges: { addToPeriodTotals: jest.Mock; insertCharge: jest.Mock };
  let rater: UsageRater;

  beforeEach(() => {
    rateCards = { findEffective: jest.fn().mockResolvedValue(PRICE) };
    charges = {
      addToPeriodTotals: jest
        .fn()
        .mockResolvedValue({ inputBefore: 0n, outputBefore: 0n }),
      insertCharge: jest.fn().mockResolvedValue(undefined),
    };
    rater = new UsageRater(
      rateCards as unknown as RateCardRepository,
      charges as unknown as UsageChargesRepository,
    );
  });

  it('billable: looks up the price at the STORED occurred_at, advances totals, inserts the charge', async () => {
    const charge = await rater.chargeEvent(DB, EVENT, STORED_AT);
    expect(rateCards.findEffective).toHaveBeenCalledWith(
      EVENT.tenantId,
      'mock',
      'mock-small',
      STORED_AT,
      DB,
    );
    const periodStart = new Date('2026-11-01T00:00:00.000Z');
    expect(charges.addToPeriodTotals).toHaveBeenCalledWith(
      DB,
      {
        tenantId: EVENT.tenantId,
        periodStart,
        provider: 'mock',
        model: 'mock-small',
      },
      10,
      4,
    );
    expect(charge).toEqual({
      usageEventId: EVENT.id,
      tenantId: EVENT.tenantId,
      periodStart,
      rateCardVersionId: 'version-1',
      inputUcr: 5_000n,
      outputUcr: 6_000n,
      markupUcr: 2_200n,
      totalUcr: 13_200n,
      billable: true,
      nonBillableReason: null,
    });
    expect(charges.insertCharge).toHaveBeenCalledWith(DB, charge);
  });

  it('rates with the period totals before the event (tiers)', async () => {
    rateCards.findEffective.mockResolvedValue({
      ...PRICE,
      markupBps: 0,
      input: [
        { startTokens: 0n, ucrPer1k: 2_000n },
        { startTokens: 100n, ucrPer1k: 1_000n },
      ],
    });
    charges.addToPeriodTotals.mockResolvedValue({
      inputBefore: 95n,
      outputBefore: 0n,
    });
    const charge = await rater.chargeEvent(DB, EVENT, STORED_AT);
    // 5 × 2 + 5 × 1
    expect(charge.inputUcr).toBe(15n);
  });

  it('unknown model → 0 µcr, reason unknown_model, totals untouched', async () => {
    rateCards.findEffective.mockResolvedValue(null);
    const charge = await rater.chargeEvent(DB, EVENT, STORED_AT);
    expect(charge).toMatchObject({
      billable: false,
      nonBillableReason: 'unknown_model',
      rateCardVersionId: null,
      totalUcr: 0n,
    });
    expect(charges.addToPeriodTotals).not.toHaveBeenCalled();
    expect(charges.insertCharge).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ outcome: 'provider_error_before_output' as const }, 'pre_output_error'],
    [{ outcome: 'cache_hit' as const, cacheHit: true }, 'cache_hit'],
    [{ promptTokens: 0, completionTokens: 0 }, 'zero_tokens'],
  ])('%j → %s without a price lookup', async (overrides, reason) => {
    const charge = await rater.chargeEvent(
      DB,
      { ...EVENT, ...overrides },
      STORED_AT,
    );
    expect(charge).toMatchObject({
      billable: false,
      nonBillableReason: reason,
    });
    expect(rateCards.findEffective).not.toHaveBeenCalled();
    expect(charges.addToPeriodTotals).not.toHaveBeenCalled();
  });
});
