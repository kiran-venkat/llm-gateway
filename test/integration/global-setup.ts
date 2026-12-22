import { execFileSync } from 'child_process';
import { resolve } from 'path';
import { PrismaClient } from '@prisma/client';
import { parseDatabaseUrl } from '../../scripts/lib/mock-tenant';
import { REPO_ROOT, assertSafeTestTarget, loadTestEnv } from './helpers/env';

/**
 * Runs once before all integration tests:
 *   1. SAFETY GUARD: abort unless DB name ends in _test and Redis is DB 15.
 *   2. Create the test database if it is missing.
 *   3. Apply migrations with `prisma migrate deploy`.
 */
export default async function globalSetup(): Promise<void> {
  const targets = loadTestEnv();
  assertSafeTestTarget(targets);

  await ensureDatabase(targets.databaseUrl);

  execFileSync(
    resolve(REPO_ROOT, 'node_modules/.bin/prisma'),
    ['migrate', 'deploy'],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: targets.databaseUrl },
      stdio: 'pipe',
    },
  );
}

async function ensureDatabase(databaseUrl: string): Promise<void> {
  const { database } = parseDatabaseUrl(databaseUrl);
  // The name goes into CREATE DATABASE, which cannot take a bind parameter.
  if (!/^[a-z0-9_]+$/.test(database)) {
    throw new Error(
      `Refusing to create database with unusual name '${database}'`,
    );
  }

  const maintenanceUrl = new URL(databaseUrl);
  maintenanceUrl.pathname = '/postgres';
  const admin = new PrismaClient({ datasourceUrl: maintenanceUrl.toString() });
  try {
    const rows = await admin.$queryRaw<Array<{ exists: number }>>`
      SELECT 1 AS exists FROM pg_database WHERE datname = ${database}`;
    if (rows.length === 0) {
      await admin.$executeRawUnsafe(`CREATE DATABASE "${database}"`);
    }
  } finally {
    await admin.$disconnect();
  }
}
