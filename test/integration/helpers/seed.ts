import { PrismaClient } from '@prisma/client';
import { upsertMockTenant } from '../../../scripts/lib/mock-tenant';

export interface SeededMockTenant {
  tenantId: string;
  apiKeyId: string;
  /** Raw bearer token for Authorization headers. */
  apiKey: string;
}

/**
 * Create a tenant, an API key and a `mock` provider config (dummy key
 * encrypted with the test ENCRYPTION_KEY). Call after resetDb().
 */
export async function seedMockTenant(
  prisma: PrismaClient,
  slug = 'mock-tenant',
): Promise<SeededMockTenant> {
  const hex = process.env.ENCRYPTION_KEY ?? '';
  const seed = await upsertMockTenant(prisma, Buffer.from(hex, 'hex'), slug);
  if (!seed.rawApiKey) {
    throw new Error(
      `seedMockTenant: tenant '${slug}' already had a key; call resetDb() first`,
    );
  }
  return {
    tenantId: seed.tenantId,
    apiKeyId: seed.apiKeyId,
    apiKey: seed.rawApiKey,
  };
}
