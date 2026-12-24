/**
 * seed-demo-pricing.ts: one-off seed for the public demo database (Neon).
 *
 * The gateway refuses a model with no rate-card price (422 model_not_priced),
 * so a fresh database needs prices for the demo's Gemini models before the
 * first demo request. This script:
 *   1. upserts model_pricing (COGS, USD per 1k tokens) for DEMO_GEMINI_PRICING;
 *   2. creates the platform default rate card from model_pricing
 *      (seedDefaultRateCard, markup DEFAULT_MARKUP_BPS, default 20%) if none
 *      exists yet. If a default card already exists it changes nothing and
 *      says how to add prices (a new version via the admin API; versions are
 *      immutable once effective).
 *
 * Usage (DATABASE_URL = the Neon connection string; nothing is printed from it):
 *   DATABASE_URL='postgresql://…?sslmode=require' npx ts-node scripts/seed-demo-pricing.ts
 *
 * Idempotent. Unlike seed-mock it may target a remote database on purpose:
 * it only inserts prices, never deletes, and never touches tenants.
 */

import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import {
  DEFAULT_CARD_EFFECTIVE_FROM,
  readMarkupBps,
  readUsdPerCredit,
  seedDefaultRateCard,
} from './seed-rate-card';

/**
 * Paid-tier list prices (USD per 1k tokens) of the Gemini free-tier text
 * models, from https://ai.google.dev/gemini-api/docs/pricing (checked
 * 2026-12-24). The demo runs on the free tier, so Google charges nothing;
 * these prices only make the demo's credit ledger realistic.
 */
export const DEMO_GEMINI_PRICING = [
  { model: 'gemini-3.5-flash-lite', input: '0.0003', output: '0.0025' },
  { model: 'gemini-3.1-flash-lite', input: '0.00025', output: '0.0015' },
  { model: 'gemini-2.5-flash-lite', input: '0.0001', output: '0.0004' },
] as const;

const logger = new Logger('seed-demo-pricing');

export async function seedDemoPricing(
  prisma: PrismaClient,
  options: { markupBps?: number; usdPerCredit?: string } = {},
): Promise<{ cardCreated: boolean; rateCardId: string }> {
  for (const p of DEMO_GEMINI_PRICING) {
    await prisma.modelPricing.upsert({
      where: {
        provider_model_validFrom: {
          provider: 'gemini',
          model: p.model,
          validFrom: DEFAULT_CARD_EFFECTIVE_FROM,
        },
      },
      create: {
        provider: 'gemini',
        model: p.model,
        inputCostPer1kTokens: p.input,
        outputCostPer1kTokens: p.output,
        validFrom: DEFAULT_CARD_EFFECTIVE_FROM,
      },
      update: {},
    });
  }
  const card = await seedDefaultRateCard(prisma, options);
  return { cardCreated: card.created, rateCardId: card.rateCardId };
}

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const prisma = new PrismaClient();
  try {
    const result = await seedDemoPricing(prisma, {
      markupBps: readMarkupBps(process.env.DEFAULT_MARKUP_BPS),
      usdPerCredit: readUsdPerCredit(process.env.USD_PER_CREDIT),
    });
    if (result.cardCreated) {
      logger.log(
        `Default rate card ${result.rateCardId} created with prices for: ${DEMO_GEMINI_PRICING.map((p) => p.model).join(', ')}`,
      );
    } else {
      logger.log(
        `model_pricing upserted. A default rate card already exists (${result.rateCardId}); nothing changed there. If a demo model is missing from it, add a version with POST /api/v1/admin/rate-cards/${result.rateCardId}/versions.`,
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    logger.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
