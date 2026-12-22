import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { DbClient } from '../../../src/modules/billing/db-client';
import { AccountCode } from '../../../src/modules/billing/ledger/ledger.types';

/** code → account id of a tenant's ledger accounts. */
export async function accountIds(
  prisma: PrismaClient,
  tenantId: string,
): Promise<Record<AccountCode, string>> {
  const rows = await prisma.ledgerAccount.findMany({ where: { tenantId } });
  return Object.fromEntries(rows.map((r) => [r.code, r.id])) as Record<
    AccountCode,
    string
  >;
}

/** code → cached balance (µcr, normal-side orientation). */
export async function balances(
  prisma: PrismaClient,
  tenantId: string,
): Promise<Record<AccountCode, bigint>> {
  const rows = await prisma.ledgerAccount.findMany({ where: { tenantId } });
  return Object.fromEntries(rows.map((r) => [r.code, r.balance])) as Record<
    AccountCode,
    bigint
  >;
}

/** INSERT a journal entry with raw SQL (no LedgerService). Returns its id. */
export async function rawInsertEntry(
  db: DbClient,
  tenantId: string,
  kind = 'adjustment',
): Promise<string> {
  const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    INSERT INTO journal_entries (tenant_id, kind, idempotency_key, request_hash)
    VALUES (${tenantId}::uuid, ${kind}, ${`raw:${randomUUID()}`}, ${'0'.repeat(64)})
    RETURNING id::text AS id
  `);
  return rows[0].id;
}

export async function rawInsertPosting(
  db: DbClient,
  entryId: string,
  accountId: string,
  amount: bigint,
): Promise<void> {
  await db.$executeRaw(Prisma.sql`
    INSERT INTO ledger_postings (entry_id, account_id, amount)
    VALUES (${entryId}::uuid, ${accountId}::uuid, ${amount}::bigint)
  `);
}

/** One raw-SQL entry with its postings, committed in its own transaction. */
export async function rawEntry(
  prisma: PrismaClient,
  tenantId: string,
  postings: Array<[accountId: string, amount: bigint]>,
): Promise<string> {
  return prisma.$transaction(async (tx) => {
    const id = await rawInsertEntry(tx, tenantId);
    for (const [accountId, amount] of postings) {
      await rawInsertPosting(tx, id, accountId, amount);
    }
    return id;
  });
}

/** Create a bare tenant row (no API key, no ledger). */
export async function insertTenant(
  prisma: PrismaClient,
  slug: string,
): Promise<string> {
  const tenant = await prisma.tenant.create({
    data: { name: slug, slug },
  });
  return tenant.id;
}

/** Min/median/max of a list of numbers (ms). */
export function stats(values: number[]): {
  min: number;
  median: number;
  max: number;
} {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    min: sorted[0],
    median: sorted[Math.floor(sorted.length / 2)],
    max: sorted[sorted.length - 1],
  };
}
