import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { DbClient } from '../db-client';
import {
  AccountCode,
  EntryKind,
  JournalEntryRecord,
  PostingRecord,
} from './ledger.types';

/** Limits for LedgerService's own transaction (one wallet row serialises). */
export const LEDGER_TX_MAX_WAIT_MS = 10_000;
export const LEDGER_TX_TIMEOUT_MS = 15_000;

export interface NewEntryRow {
  tenantId: string;
  kind: EntryKind;
  idempotencyKey: string;
  referenceType: string | null;
  referenceId: string | null;
  effectiveAt: Date | null;
  memo: string | null;
  reversesEntryId: string | null;
  requestHash: string;
}

export interface StoredEntry extends JournalEntryRecord {
  requestHash: string;
}

interface EntryRow {
  id: string;
  tenant_id: string;
  kind: EntryKind;
  idempotency_key: string;
  reference_type: string | null;
  reference_id: string | null;
  effective_at: Date;
  posted_at: Date;
  memo: string | null;
  reverses_entry_id: string | null;
  request_hash: string;
}

const ENTRY_COLUMNS = Prisma.sql`
  id::text AS id, tenant_id::text AS tenant_id, kind, idempotency_key,
  reference_type, reference_id, effective_at, posted_at, memo,
  reverses_entry_id::text AS reverses_entry_id, request_hash`;

/**
 * All writes to billing_accounts, ledger_accounts, journal_entries and
 * ledger_postings. Only LedgerService uses it. Every method takes the
 * DbClient to run on, so a caller's transaction can carry the write.
 *
 * Account balances are NOT written here: the AFTER INSERT trigger on
 * ledger_postings applies each posting to its account (and enforces the
 * same-tenant rule and min_balance).
 */
@Injectable()
export class LedgerRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The root client (outside any transaction). */
  get root(): DbClient {
    return this.prisma;
  }

  async transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(fn, {
      maxWait: LEDGER_TX_MAX_WAIT_MS,
      timeout: LEDGER_TX_TIMEOUT_MS,
    });
  }

  /**
   * Idempotent provisioning: a prepaid billing_accounts row and all 8 ledger
   * accounts. customer_available's floor follows the billing mode (0 for
   * prepaid, −credit_limit for postpaid, D8); customer_reserved's is 0;
   * the rest have none. Same SQL as the migration backfill.
   */
  async ensureTenantLedger(db: DbClient, tenantId: string): Promise<void> {
    await db.$executeRaw(Prisma.sql`
      INSERT INTO billing_accounts (tenant_id)
      VALUES (${tenantId}::uuid)
      ON CONFLICT (tenant_id) DO NOTHING
    `);
    await db.$executeRaw(Prisma.sql`
      INSERT INTO ledger_accounts (tenant_id, code, normal_side, min_balance)
      SELECT b.tenant_id, c.code, c.normal_side,
             CASE c.code
               WHEN 'customer_available' THEN
                 CASE b.mode WHEN 'postpaid' THEN -b.credit_limit_ucr ELSE 0 END
               WHEN 'customer_reserved' THEN 0
               ELSE NULL
             END
      FROM billing_accounts b
      CROSS JOIN (VALUES
        ('customer_available', 'credit'),
        ('customer_reserved', 'credit'),
        ('revenue_usage', 'credit'),
        ('grants', 'debit'),
        ('accounts_receivable', 'debit'),
        ('stripe_cash', 'debit'),
        ('write_off', 'debit'),
        ('refunds', 'debit')
      ) AS c(code, normal_side)
      WHERE b.tenant_id = ${tenantId}::uuid
      ON CONFLICT (tenant_id, code) DO NOTHING
    `);
  }

  /** code → account id for the tenant's accounts among `codes`. */
  async findAccountIds(
    db: DbClient,
    tenantId: string,
    codes: AccountCode[],
  ): Promise<Map<AccountCode, string>> {
    const rows = await db.$queryRaw<Array<{ id: string; code: AccountCode }>>(
      Prisma.sql`
        SELECT id::text AS id, code FROM ledger_accounts
        WHERE tenant_id = ${tenantId}::uuid AND code = ANY(${codes}::text[])
      `,
    );
    return new Map(rows.map((r) => [r.code, r.id]));
  }

  /** INSERT … ON CONFLICT (idempotency_key) DO NOTHING. Null on conflict. */
  async insertEntry(
    db: DbClient,
    row: NewEntryRow,
  ): Promise<StoredEntry | null> {
    const effectiveAt = row.effectiveAt
      ? Prisma.sql`${row.effectiveAt}::timestamptz`
      : Prisma.sql`now()`;
    const rows = await db.$queryRaw<EntryRow[]>(Prisma.sql`
      INSERT INTO journal_entries (
        tenant_id, kind, idempotency_key, reference_type, reference_id,
        effective_at, memo, reverses_entry_id, request_hash)
      VALUES (
        ${row.tenantId}::uuid, ${row.kind}, ${row.idempotencyKey},
        ${row.referenceType}, ${row.referenceId}, ${effectiveAt}, ${row.memo},
        ${row.reversesEntryId}::uuid, ${row.requestHash})
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING ${ENTRY_COLUMNS}
    `);
    return rows[0] ? toStoredEntry(rows[0]) : null;
  }

  /**
   * By idempotency key, without tenant scope on purpose: the key is global,
   * so a reuse from another tenant must surface as a conflict.
   */
  async findEntryByKey(
    db: DbClient,
    idempotencyKey: string,
  ): Promise<StoredEntry | null> {
    const rows = await db.$queryRaw<EntryRow[]>(Prisma.sql`
      SELECT ${ENTRY_COLUMNS} FROM journal_entries
      WHERE idempotency_key = ${idempotencyKey}
    `);
    return rows[0] ? toStoredEntry(rows[0]) : null;
  }

  /**
   * One INSERT, rows in the given order. The caller passes them sorted by
   * account id: the balance trigger locks each account as its row goes in,
   * so the lock order is fixed.
   */
  async insertPostings(
    db: DbClient,
    entryId: string,
    postings: Array<{ accountId: string; amount: bigint }>,
  ): Promise<Array<{ id: string; accountId: string; amount: bigint }>> {
    const values = postings.map(
      (p) =>
        Prisma.sql`(${entryId}::uuid, ${p.accountId}::uuid, ${p.amount}::bigint)`,
    );
    const rows = await db.$queryRaw<
      Array<{ id: string; account_id: string; amount: bigint }>
    >(Prisma.sql`
      INSERT INTO ledger_postings (entry_id, account_id, amount)
      VALUES ${Prisma.join(values)}
      RETURNING id::text AS id, account_id::text AS account_id, amount
    `);
    return rows.map((r) => ({
      id: r.id,
      accountId: r.account_id,
      amount: r.amount,
    }));
  }

  async postingsOf(db: DbClient, entryId: string): Promise<PostingRecord[]> {
    const rows = await db.$queryRaw<
      Array<{
        id: string;
        entry_id: string;
        account_id: string;
        code: AccountCode;
        amount: bigint;
      }>
    >(Prisma.sql`
      SELECT p.id::text AS id, p.entry_id::text AS entry_id,
             p.account_id::text AS account_id, a.code, p.amount
      FROM ledger_postings p
      JOIN ledger_accounts a ON a.id = p.account_id
      WHERE p.entry_id = ${entryId}::uuid
      ORDER BY p.account_id
    `);
    return rows.map((r) => ({
      id: r.id,
      entryId: r.entry_id,
      accountId: r.account_id,
      code: r.code,
      amount: r.amount,
    }));
  }

  /** balance − min_balance of one account (null floor → null). */
  async spendable(
    db: DbClient,
    tenantId: string,
    code: AccountCode,
  ): Promise<bigint | null> {
    const rows = await db.$queryRaw<Array<{ spendable: bigint | null }>>(
      Prisma.sql`
        SELECT balance - min_balance AS spendable FROM ledger_accounts
        WHERE tenant_id = ${tenantId}::uuid AND code = ${code}
      `,
    );
    return rows[0]?.spendable ?? null;
  }
}

function toStoredEntry(r: EntryRow): StoredEntry {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    kind: r.kind,
    idempotencyKey: r.idempotency_key,
    referenceType: r.reference_type,
    referenceId: r.reference_id,
    effectiveAt: r.effective_at,
    postedAt: r.posted_at,
    memo: r.memo,
    reversesEntryId: r.reverses_entry_id,
    requestHash: r.request_hash,
  };
}
