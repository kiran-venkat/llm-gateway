/**
 * seed-mock.ts — seed a tenant that uses the free, offline `mock` provider.
 *
 * Usage (reads the committed, dummy-only .env.billing-dev):
 *   npm run dev:billing:seed
 * or with explicit values:
 *   DATABASE_URL=postgresql://gateway@localhost:5432/llmgateway_billing_dev \
 *   ENCRYPTION_KEY=<64 hex chars, same value the server runs with> \
 *   npx ts-node scripts/seed-mock.ts
 *
 * Idempotent, safe to run any number of times:
 * - creates tenant `mock-tenant` and one API key if missing (the raw key is
 *   printed only when it is created);
 * - (re)writes the `mock` provider config, encrypted with the CURRENT
 *   ENCRYPTION_KEY, so a key change can never strand the tenant;
 * - upserts `model_pricing` for mock/mock-small and mock/mock-large so
 *   successful calls get costUsd > 0. The server loads prices at boot, so
 *   seed before starting it (or restart after seeding);
 * - creates the tenant's ledger, sets default_max_tokens 50 and grants
 *   MOCK_SEED_CREDITS (env, default 1000) credits once (idempotency key
 *   grant:seed:<tenant id>).
 *
 * Safety: refuses unless DATABASE_URL points at localhost AND the database is
 * `llmgateway_billing_dev` or ends in `_test`. It never touches `llmgateway`.
 */

import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import {
  isLocalHost,
  parseDatabaseUrl,
  upsertMockTenant,
  seedMockBilling,
  MOCK_SEED_CREDITS,
} from './lib/mock-tenant';

const ALLOWED_DATABASE = 'llmgateway_billing_dev';

/** Fixed so re-runs hit the same (provider, model, validFrom) row. */
const MOCK_PRICING_VALID_FROM = new Date('2026-01-01T00:00:00.000Z');

/** Small fixed USD-per-1k prices for the mock models (analytics COGS only). */
export const MOCK_PRICING = [
  { model: 'mock-small', input: 0.0005, output: 0.0015 },
  { model: 'mock-large', input: 0.003, output: 0.015 },
] as const;

async function upsertMockPricing(prisma: PrismaClient): Promise<void> {
  for (const p of MOCK_PRICING) {
    await prisma.modelPricing.upsert({
      where: {
        provider_model_validFrom: {
          provider: 'mock',
          model: p.model,
          validFrom: MOCK_PRICING_VALID_FROM,
        },
      },
      create: {
        provider: 'mock',
        model: p.model,
        inputCostPer1kTokens: p.input,
        outputCostPer1kTokens: p.output,
        validFrom: MOCK_PRICING_VALID_FROM,
      },
      update: {
        inputCostPer1kTokens: p.input,
        outputCostPer1kTokens: p.output,
        validTo: null,
      },
    });
  }
}

const logger = new Logger('seed-mock');

export function assertSeedTarget(databaseUrl: string | undefined): void {
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }
  const { host, database } = parseDatabaseUrl(databaseUrl);
  if (!isLocalHost(host)) {
    throw new Error(`Refusing to seed: host '${host}' is not localhost`);
  }
  if (database !== ALLOWED_DATABASE && !database.endsWith('_test')) {
    throw new Error(
      `Refusing to seed: database '${database}' is not '${ALLOWED_DATABASE}' and does not end in '_test'`,
    );
  }
}

function readEncryptionKey(): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error('ENCRYPTION_KEY must be 64 lowercase hex characters');
  }
  return Buffer.from(hex, 'hex');
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  assertSeedTarget(databaseUrl);
  const encryptionKey = readEncryptionKey();
  const { database } = parseDatabaseUrl(databaseUrl as string);

  const prisma = new PrismaClient();
  try {
    const seed = await upsertMockTenant(prisma, encryptionKey);
    // MOCK_SEED_CREDITS overrides the one-time seed grant (e.g. '1' to reach
    // a 402 quickly). The grant is idempotent per tenant: a re-run with the
    // same value replays it; a different value is rejected (409), so reset
    // the database to change it.
    await seedMockBilling(
      prisma,
      seed.tenantId,
      process.env.MOCK_SEED_CREDITS ?? MOCK_SEED_CREDITS,
    );
    await upsertMockPricing(prisma);
    logger.log(`Database: ${database}`);
    logger.log(
      `Tenant ${seed.tenantId} (${seed.created.tenant ? 'created' : 'exists'})`,
    );
    logger.log(
      `Mock provider config ${
        seed.created.providerConfig ? 'created' : 'rewritten'
      } with the current ENCRYPTION_KEY`,
    );
    logger.log(
      `model_pricing upserted: ${MOCK_PRICING.map((p) => `mock/${p.model}`).join(', ')}`,
    );
    if (seed.rawApiKey) {
      logger.log('API key created. It is shown once; save it now:');
      process.stdout.write(`${seed.rawApiKey}\n`);
    } else {
      logger.log(
        `An API key already exists (prefix ${seed.apiKeyPrefix}); raw keys are never stored, so it cannot be shown again.`,
      );
      logger.log(
        `To create another: POST /api/v1/keys {"tenant_id":"${seed.tenantId}","name":"dev"} with "Authorization: Bearer <ADMIN_SECRET>" (see README, "Billing dev environment").`,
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
