import { PrismaClient } from '@prisma/client';
import {
  seedDefaultRateCard,
  SeedRateCardResult,
} from '../../../scripts/seed-rate-card';
import { MOCK_PRICING } from '../../../scripts/seed-mock';

/** The mock model_pricing rows seed-mock writes, valid from 2026-01-01. */
export const MOCK_PRICING_VALID_FROM = new Date('2026-01-01T00:00:00.000Z');

/**
 * Insert the mock model_pricing rows (same prices as seed-mock) and seed the
 * default rate card from them with the real seed function. Call after
 * resetDb(). Defaults: markup 2000 bps, USD_PER_CREDIT 0.001, so
 * mock-small = 500,000 / 1,500,000 µcr per 1k (input / output).
 */
export async function seedMockPricesAndDefaultCard(
  prisma: PrismaClient,
  markupBps = 2000,
): Promise<SeedRateCardResult> {
  for (const p of MOCK_PRICING) {
    await prisma.modelPricing.create({
      data: {
        provider: 'mock',
        model: p.model,
        inputCostPer1kTokens: p.input,
        outputCostPer1kTokens: p.output,
        validFrom: MOCK_PRICING_VALID_FROM,
      },
    });
  }
  const result = await seedDefaultRateCard(prisma, { markupBps });
  if (!result.created) {
    throw new Error(
      'seedMockPricesAndDefaultCard: default card already existed',
    );
  }
  return result;
}

/** Sleep until the wall clock is past `at` (plus a small margin). */
export async function waitUntilPast(at: Date, marginMs = 50): Promise<void> {
  const ms = at.getTime() + marginMs - Date.now();
  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
}
