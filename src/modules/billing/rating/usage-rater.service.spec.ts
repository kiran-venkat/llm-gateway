import { UsageEvent } from '../metering/usage-event.types';
import { DbClient } from '../db-client';
import { UsageChargesRepository } from './usage-charges.repository';
import { UsageRater, RatingPrice } from './usage-rater.service';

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
const PERIOD_START = new Date('2026-12-01T00:00:00.000Z');
const PRICE: RatingPrice = {
  markupBps: 2000,
  input: [{ startTokens: 0n, ucrPer1k: 500_000n }],
  output: [{ startTokens: 0n, ucrPer1k: 1_500_000n }],
};
const DB = {} as DbClient;

describe('UsageRater', () => {
  let charges: { addToPeriodTotals: jest.Mock };
  let rater: UsageRater;

  beforeEach(() => {
    charges = {
      addToPeriodTotals: jest
        .fn()
        .mockResolvedValue({ inputBefore: 0n, outputBefore: 0n }),
    };
    rater = new UsageRater(charges as unknown as UsageChargesRepository);
  });

  it('advances the period totals by the event tokens and rates them against the totals before', async () => {
    const charge = await rater.rate(DB, EVENT, PERIOD_START, PRICE);
    expect(charges.addToPeriodTotals).toHaveBeenCalledWith(
      DB,
      {
        tenantId: EVENT.tenantId,
        periodStart: PERIOD_START,
        provider: 'mock',
        model: 'mock-small',
      },
      10,
      4,
    );
    // 10 × 0.5 + 4 × 1.5 = 11 µcr·1000 per token-unit, +20% markup.
    expect(charge.inputUcr + charge.outputUcr + charge.markupUcr).toBe(
      charge.totalUcr,
    );
    expect(charge.totalUcr).toBe(13_200n);
  });

  it('prices against totals already in the period (telescoped)', async () => {
    charges.addToPeriodTotals.mockResolvedValue({
      inputBefore: 100n,
      outputBefore: 50n,
    });
    const later = await rater.rate(DB, EVENT, PERIOD_START, PRICE);
    charges.addToPeriodTotals.mockResolvedValue({
      inputBefore: 0n,
      outputBefore: 0n,
    });
    const first = await rater.rate(DB, EVENT, PERIOD_START, PRICE);
    // Flat tier: the same tokens cost the same wherever they land.
    expect(later.totalUcr).toBe(first.totalUcr);
  });
});
