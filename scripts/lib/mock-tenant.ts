import { PrismaClient } from '@prisma/client';
import { randomBytes } from 'crypto';
import { encrypt } from '../../src/common/utils/encryption.util';
import { PrismaService } from '../../src/prisma/prisma.service';
import { parseCredits } from '../../src/modules/billing/credits.util';
import { grantPostings } from '../../src/modules/billing/ledger/journal-shapes';
import { LedgerService } from '../../src/modules/billing/ledger/ledger.service';
import { LedgerRepository } from '../../src/modules/billing/ledger/ledger.repository';
import { hashApiKey } from '../../src/common/utils/hash.util';

/**
 * Shared by scripts/seed-mock.ts and the integration test helpers, so the
 * manual demo and the tests run against the same tenant shape.
 */

export const MOCK_TENANT_SLUG = 'mock-tenant';

/** Placeholder stored (encrypted) as the mock provider's "API key". */
export const MOCK_DUMMY_PROVIDER_KEY = 'mock-provider-dummy-key';

export interface MockTenantSeed {
  tenantId: string;
  apiKeyId: string;
  /**
   * The raw API key, only when this call created it. Raw keys are never
   * stored, so a re-run cannot show an existing key again.
   */
  rawApiKey: string | null;
  apiKeyPrefix: string;
  created: { tenant: boolean; apiKey: boolean; providerConfig: boolean };
}

/** Same format as ApiKeysService: `lgk_` + 64 hex chars. */
function generateRawKey(): string {
  return `lgk_${randomBytes(32).toString('hex')}`;
}

/**
 * Idempotently create the mock tenant, one API key and a `mock` provider
 * config whose key is a dummy value encrypted with `encryptionKey`.
 *
 * The provider config is (re)written on every call, encrypted with the
 * CURRENT `encryptionKey`, so a tenant seeded under a different key is
 * never stranded (the server would fail to decrypt it). The dummy value
 * carries no secret, so overwriting it is always safe.
 */
export async function upsertMockTenant(
  prisma: PrismaClient,
  encryptionKey: Buffer,
  slug: string = MOCK_TENANT_SLUG,
): Promise<MockTenantSeed> {
  const created = { tenant: false, apiKey: false, providerConfig: false };

  let tenant = await prisma.tenant.findUnique({ where: { slug } });
  if (!tenant) {
    tenant = await prisma.tenant.create({
      data: { name: 'Mock Tenant', slug, plan: 'pro' },
    });
    created.tenant = true;
  }

  let rawApiKey: string | null = null;
  let apiKey = await prisma.apiKey.findFirst({
    where: { tenantId: tenant.id, isActive: true },
    orderBy: { createdAt: 'asc' },
  });
  if (!apiKey) {
    rawApiKey = generateRawKey();
    apiKey = await prisma.apiKey.create({
      data: {
        tenantId: tenant.id,
        keyHash: hashApiKey(rawApiKey),
        keyPrefix: rawApiKey.slice(0, 14),
        name: 'Mock seed key',
        isActive: true,
      },
    });
    created.apiKey = true;
  }

  const config = await prisma.providerConfig.findUnique({
    where: { tenantId_provider: { tenantId: tenant.id, provider: 'mock' } },
  });
  const { ciphertext, iv } = encrypt(MOCK_DUMMY_PROVIDER_KEY, encryptionKey);
  await prisma.providerConfig.upsert({
    where: { tenantId_provider: { tenantId: tenant.id, provider: 'mock' } },
    create: {
      tenantId: tenant.id,
      provider: 'mock',
      apiKeyEncrypted: ciphertext,
      apiKeyIv: iv,
      isActive: true,
      // High limits so load tests in later slices are not rate limited.
      rateLimitRpm: 10_000,
      rateLimitTpm: 10_000_000,
    },
    update: { apiKeyEncrypted: ciphertext, apiKeyIv: iv, isActive: true },
  });
  created.providerConfig = !config;

  return {
    tenantId: tenant.id,
    apiKeyId: apiKey.id,
    rawApiKey,
    apiKeyPrefix: apiKey.keyPrefix,
    created,
  };
}

export interface DbTarget {
  host: string;
  database: string;
}

export function parseDatabaseUrl(url: string): DbTarget {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    database: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
  };
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLocalHost(host: string): boolean {
  return LOCAL_HOSTS.has(host);
}

/** Credits granted to the mock tenant by the dev seed and the test seed. */
export const MOCK_SEED_CREDITS = '1000';
/**
 * The mock tenant's default max_tokens (billing_accounts.default_max_tokens).
 * The schema default is 4096; the mock tenant keeps the mock's old completion
 * length of 50 tokens so mock responses stay small and deterministic.
 */
export const MOCK_DEFAULT_MAX_TOKENS = 50;

/**
 * Billing for the mock tenant: ledger accounts provisioned, the default
 * max_tokens set, and credits granted. Idempotent: the grant key is per
 * tenant, so a re-run replays the same entry. Pass credits = null to skip the
 * grant (and all billing setup).
 */
export async function seedMockBilling(
  prisma: PrismaClient,
  tenantId: string,
  credits: string | null = MOCK_SEED_CREDITS,
): Promise<void> {
  if (credits === null) return;
  // Same LedgerService the server uses; the Nest DI is not needed here.
  const ledger = new LedgerService(
    new LedgerRepository(prisma as unknown as PrismaService),
  );
  await ledger.ensureTenantLedger(tenantId);
  await prisma.billingAccount.update({
    where: { tenantId },
    data: { defaultMaxTokens: MOCK_DEFAULT_MAX_TOKENS },
  });
  await ledger.post(null, {
    tenantId,
    kind: 'grant',
    idempotencyKey: `grant:seed:${tenantId}`,
    postings: grantPostings(parseCredits(credits)),
    memo: 'mock tenant seed credits',
  });
}
