/**
 * seed-mock.ts — seed a tenant that uses the free, offline `mock` provider.
 *
 * Usage:
 *   DATABASE_URL=postgresql://gateway@localhost:5432/llmgateway_billing_dev \
 *   ENCRYPTION_KEY=<64 hex chars, same value the server runs with> \
 *   npx ts-node scripts/seed-mock.ts
 *
 * Idempotent. Creates (if missing) tenant `mock-tenant`, one API key and a
 * `mock` provider config with a dummy encrypted key. Prints the raw API key
 * only when it creates it.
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
} from './lib/mock-tenant';

const ALLOWED_DATABASE = 'llmgateway_billing_dev';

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
    logger.log(`Database: ${database}`);
    logger.log(
      `Tenant ${seed.tenantId} (${seed.created.tenant ? 'created' : 'exists'})`,
    );
    logger.log(
      `Mock provider config ${seed.created.providerConfig ? 'created' : 'exists'}`,
    );
    if (seed.rawApiKey) {
      logger.log('API key created. It is shown once; save it now:');
      process.stdout.write(`${seed.rawApiKey}\n`);
    } else {
      logger.log(
        `API key exists (prefix ${seed.apiKeyPrefix}). The raw key cannot be shown again.`,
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
