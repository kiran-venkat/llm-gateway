/**
 * seed-rate-card.ts: seed the platform DEFAULT rate card from model_pricing.
 *
 * Usage (after seed-mock, which upserts the mock model_pricing rows):
 *   npm run dev:billing:seed          # runs seed-mock, then this
 * or:
 *   DATABASE_URL=postgresql://gateway@localhost:5432/llmgateway_billing_dev \
 *   [DEFAULT_MARKUP_BPS=2000] [USD_PER_CREDIT=0.001] \
 *   npx ts-node scripts/seed-rate-card.ts
 *
 * Creates one default card (tenant_id NULL) with version 1, effective
 * 2026-01-01T00:00Z, markup DEFAULT_MARKUP_BPS (default 2000 = 20%), and one
 * tier at 0 tokens per model and direction, priced from the model_pricing
 * row valid now (D2):
 *   ucr_per_1k = round(usd_per_1k / USD_PER_CREDIT × 1e6)
 * computed from decimal strings, never floats.
 *
 * Idempotent: if a default card already exists it does nothing and says so
 * (a version is immutable once effective; change prices by scheduling a new
 * version through POST /api/v1/admin/rate-cards/:id/versions).
 *
 * Safety: same target rule as seed-mock (localhost, llmgateway_billing_dev
 * or *_test). Never touches `llmgateway`.
 */

import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { configValidationSchema } from '../src/config/config.schema';
import { ucrPer1kFromUsd } from '../src/modules/billing/credits.util';
import { MAX_MARKUP_BPS } from '../src/modules/billing/rating/rating';
import { assertSeedTarget } from './seed-mock';

export const DEFAULT_CARD_NAME = 'Platform default';
export const DEFAULT_CARD_EFFECTIVE_FROM = new Date('2026-01-01T00:00:00.000Z');
export const DEFAULT_MARKUP_BPS = 2000;

export interface SeedRateCardOptions {
  markupBps?: number;
  usdPerCredit?: string;
  /** Which model_pricing rows count as "valid now". */
  now?: Date;
}

export interface SeededPrice {
  provider: string;
  model: string;
  inputUcrPer1k: bigint;
  outputUcrPer1k: bigint;
}

export interface SeedRateCardResult {
  created: boolean;
  rateCardId: string;
  versionId: string | null;
  markupBps: number;
  prices: SeededPrice[];
}

/**
 * Create the default card (version 1 + items) in one transaction, or do
 * nothing if it exists. The backdated version and its items can only be
 * written together because the immutability trigger allows changes inside
 * the transaction that created a version.
 */
export async function seedDefaultRateCard(
  prisma: PrismaClient,
  options: SeedRateCardOptions = {},
): Promise<SeedRateCardResult> {
  const markupBps = options.markupBps ?? DEFAULT_MARKUP_BPS;
  const usdPerCredit = options.usdPerCredit ?? '0.001';
  const now = options.now ?? new Date();

  const existing = await prisma.rateCard.findFirst({
    where: { tenantId: null },
  });
  if (existing) {
    return {
      created: false,
      rateCardId: existing.id,
      versionId: null,
      markupBps,
      prices: [],
    };
  }

  const pricing = await prisma.modelPricing.findMany({
    where: {
      validFrom: { lte: now },
      OR: [{ validTo: null }, { validTo: { gt: now } }],
    },
    orderBy: [{ provider: 'asc' }, { model: 'asc' }, { validFrom: 'desc' }],
  });
  const prices: SeededPrice[] = [];
  const seen = new Set<string>();
  for (const row of pricing) {
    const key = `${row.provider}/${row.model}`;
    if (seen.has(key)) continue; // latest validFrom wins
    seen.add(key);
    prices.push({
      provider: row.provider,
      model: row.model,
      inputUcrPer1k: ucrPer1kFromUsd(
        row.inputCostPer1kTokens.toFixed(),
        usdPerCredit,
      ),
      outputUcrPer1k: ucrPer1kFromUsd(
        row.outputCostPer1kTokens.toFixed(),
        usdPerCredit,
      ),
    });
  }

  return prisma.$transaction(async (tx) => {
    const card = await tx.rateCard.create({
      data: { tenantId: null, name: DEFAULT_CARD_NAME },
    });
    const version = await tx.rateCardVersion.create({
      data: {
        rateCardId: card.id,
        version: 1,
        effectiveFrom: DEFAULT_CARD_EFFECTIVE_FROM,
        markupBps,
      },
    });
    await tx.rateCardItem.createMany({
      data: prices.flatMap((p) => [
        {
          versionId: version.id,
          provider: p.provider,
          model: p.model,
          direction: 'input',
          tierStartTokens: 0n,
          ucrPer1kTokens: p.inputUcrPer1k,
        },
        {
          versionId: version.id,
          provider: p.provider,
          model: p.model,
          direction: 'output',
          tierStartTokens: 0n,
          ucrPer1kTokens: p.outputUcrPer1k,
        },
      ]),
    });
    return {
      created: true,
      rateCardId: card.id,
      versionId: version.id,
      markupBps,
      prices,
    };
  });
}

/** DEFAULT_MARKUP_BPS: integer 0..100000, default 2000. */
export function readMarkupBps(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_MARKUP_BPS;
  if (!/^\d+$/.test(raw) || Number(raw) > MAX_MARKUP_BPS) {
    throw new Error(
      `DEFAULT_MARKUP_BPS must be an integer from 0 to ${MAX_MARKUP_BPS}`,
    );
  }
  return Number(raw);
}

/** USD_PER_CREDIT through the same Joi rule as the server. */
export function readUsdPerCredit(raw: string | undefined): string {
  const { value, error } = configValidationSchema
    .extract('USD_PER_CREDIT')
    .validate(raw);
  if (error) throw new Error(error.message);
  return value as string;
}

const logger = new Logger('seed-rate-card');

async function main(): Promise<void> {
  assertSeedTarget(process.env.DATABASE_URL);
  const markupBps = readMarkupBps(process.env.DEFAULT_MARKUP_BPS);
  const usdPerCredit = readUsdPerCredit(process.env.USD_PER_CREDIT);

  const prisma = new PrismaClient();
  try {
    const result = await seedDefaultRateCard(prisma, {
      markupBps,
      usdPerCredit,
    });
    if (!result.created) {
      logger.log(
        `Default rate card already exists (${result.rateCardId}); nothing changed. Schedule new prices with POST /api/v1/admin/rate-cards/${result.rateCardId}/versions.`,
      );
      return;
    }
    logger.log(
      `Default rate card ${result.rateCardId} created: version 1 effective ${DEFAULT_CARD_EFFECTIVE_FROM.toISOString()}, markup ${markupBps} bps, USD_PER_CREDIT ${usdPerCredit}`,
    );
    for (const p of result.prices) {
      logger.log(
        `  ${p.provider}/${p.model}: input ${p.inputUcrPer1k} µcr/1k, output ${p.outputUcrPer1k} µcr/1k`,
      );
    }
    if (result.prices.length === 0) {
      logger.warn(
        'No model_pricing rows are valid now: the card prices no models.',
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
