import { PrismaClient } from '@prisma/client';
import {
  MOCK_SEED_CREDITS,
  seedMockBilling,
  upsertMockTenant,
} from '../../../scripts/lib/mock-tenant';

export interface SeededMockTenant {
  tenantId: string;
  apiKeyId: string;
  /** Raw bearer token for Authorization headers. */
  apiKey: string;
}

export interface SeedMockTenantOptions {
  /** Credits to grant (decimal string). null grants nothing and skips billing setup. */
  credits?: string | null;
}

/**
 * Create a tenant, an API key and a `mock` provider config (dummy key
 * encrypted with the test ENCRYPTION_KEY), then its billing: ledger accounts,
 * default max_tokens and credits (1,000 by default). Call after resetDb().
 * Gateway tests also need seedMockPricesAndDefaultCard() (rate_card.ts).
 */
export async function seedMockTenant(
  prisma: PrismaClient,
  slug = 'mock-tenant',
  options: SeedMockTenantOptions = {},
): Promise<SeededMockTenant> {
  const hex = process.env.ENCRYPTION_KEY ?? '';
  const seed = await upsertMockTenant(prisma, Buffer.from(hex, 'hex'), slug);
  if (!seed.rawApiKey) {
    throw new Error(
      `seedMockTenant: tenant '${slug}' already had a key; call resetDb() first`,
    );
  }
  await seedMockBilling(
    prisma,
    seed.tenantId,
    options.credits === undefined ? MOCK_SEED_CREDITS : options.credits,
  );
  return {
    tenantId: seed.tenantId,
    apiKeyId: seed.apiKeyId,
    apiKey: seed.rawApiKey,
  };
}
