import { PrismaClient } from '@prisma/client';
import { assertSafeTestTarget, loadTestEnv } from './env';

/**
 * TRUNCATE every application table (all of schema `public` except
 * _prisma_migrations), RESTART IDENTITY CASCADE.
 * Re-checks the connected database name before touching anything.
 */
export async function resetDb(prisma: PrismaClient): Promise<void> {
  assertSafeTestTarget(loadTestEnv());

  const [{ current_database: current }] = await prisma.$queryRaw<
    Array<{ current_database: string }>
  >`SELECT current_database()`;
  if (!current.endsWith('_test')) {
    throw new Error(`resetDb refused: connected to '${current}'`);
  }

  const tables = await appTables(prisma);
  if (tables.length === 0) return;
  const list = tables.map((t) => `"public"."${t}"`).join(', ');
  await prisma.$executeRawUnsafe(
    `TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`,
  );
}

export async function appTables(prisma: PrismaClient): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
    ORDER BY tablename`;
  return rows.map((r) => r.tablename);
}
