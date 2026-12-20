import { Prisma } from '@prisma/client';
import { DbClient } from '../db-client';

/**
 * Read-only SQL checks for the ledger invariants (plan §3.3). Each returns
 * the offending rows, so an empty array means the invariant holds. Used by
 * the integration tests now and by slice 9's reconciliation checks.
 * `tenantId` narrows the check to one tenant; omit it for all tenants.
 */

/** I1: an entry whose postings do not sum to 0, or that has < 2 postings. */
export interface UnbalancedEntry {
  entryId: string;
  tenantId: string;
  postingCount: number;
  sum: bigint;
}

/** I2: an account whose cached balance ≠ signed sum of its postings. */
export interface BalanceDrift {
  accountId: string;
  tenantId: string;
  code: string;
  balance: bigint;
  /** Σ postings in the account's normal-side orientation. */
  expected: bigint;
}

function tenantFilter(column: Prisma.Sql, tenantId?: string): Prisma.Sql {
  return tenantId
    ? Prisma.sql`AND ${column} = ${tenantId}::uuid`
    : Prisma.empty;
}

export async function findUnbalancedEntries(
  db: DbClient,
  tenantId?: string,
): Promise<UnbalancedEntry[]> {
  const rows = await db.$queryRaw<
    Array<{ entry_id: string; tenant_id: string; n: bigint; total: bigint }>
  >(Prisma.sql`
    SELECT e.id::text AS entry_id, e.tenant_id::text AS tenant_id,
           count(p.id) AS n, COALESCE(sum(p.amount), 0)::bigint AS total
    FROM journal_entries e
    LEFT JOIN ledger_postings p ON p.entry_id = e.id
    WHERE true ${tenantFilter(Prisma.sql`e.tenant_id`, tenantId)}
    GROUP BY e.id, e.tenant_id
    HAVING count(p.id) < 2 OR COALESCE(sum(p.amount), 0) <> 0
    ORDER BY e.id
  `);
  return rows.map((r) => ({
    entryId: r.entry_id,
    tenantId: r.tenant_id,
    postingCount: Number(r.n),
    sum: r.total,
  }));
}

export async function findBalanceDrift(
  db: DbClient,
  tenantId?: string,
): Promise<BalanceDrift[]> {
  const rows = await db.$queryRaw<
    Array<{
      account_id: string;
      tenant_id: string;
      code: string;
      balance: bigint;
      expected: bigint;
    }>
  >(Prisma.sql`
    SELECT a.id::text AS account_id, a.tenant_id::text AS tenant_id, a.code,
           a.balance, s.expected
    FROM ledger_accounts a
    CROSS JOIN LATERAL (
      SELECT (CASE a.normal_side WHEN 'debit' THEN 1 ELSE -1 END
              * COALESCE(sum(p.amount), 0))::bigint AS expected
      FROM ledger_postings p WHERE p.account_id = a.id
    ) s
    WHERE a.balance <> s.expected
      ${tenantFilter(Prisma.sql`a.tenant_id`, tenantId)}
    ORDER BY a.tenant_id, a.code
  `);
  return rows.map((r) => ({
    accountId: r.account_id,
    tenantId: r.tenant_id,
    code: r.code,
    balance: r.balance,
    expected: r.expected,
  }));
}
