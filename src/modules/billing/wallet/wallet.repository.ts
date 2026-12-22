import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AccountCode, EntryKind } from '../ledger/ledger.types';
import { LedgerCursor } from './ledger-cursor';

export interface WalletRow {
  mode: 'prepaid' | 'postpaid';
  available: bigint;
  reserved: bigint;
  minBalance: bigint | null;
}

export interface LedgerPageEntry {
  id: string;
  kind: EntryKind;
  idempotencyKey: string;
  referenceType: string | null;
  referenceId: string | null;
  effectiveAt: Date;
  postedAt: Date;
  /** posted_at in epoch microseconds (exact), for the cursor. */
  postedAtUs: string;
  memo: string | null;
  reversesEntryId: string | null;
  postings: Array<{ code: AccountCode; amount: bigint }>;
}

/**
 * Read-only queries for the wallet and ledger history. Every query is
 * scoped to one tenant. Writes go through LedgerService only.
 */
@Injectable()
export class WalletRepository {
  constructor(private readonly prisma: PrismaService) {}

  async tenantExists(tenantId: string): Promise<boolean> {
    return (await this.prisma.tenant.count({ where: { id: tenantId } })) === 1;
  }

  async wallet(tenantId: string): Promise<WalletRow | null> {
    const rows = await this.prisma.$queryRaw<
      Array<{
        mode: 'prepaid' | 'postpaid';
        available: bigint | null;
        reserved: bigint | null;
        min_balance: bigint | null;
      }>
    >(Prisma.sql`
      SELECT b.mode,
             av.balance AS available, av.min_balance,
             rs.balance AS reserved
      FROM billing_accounts b
      LEFT JOIN ledger_accounts av
        ON av.tenant_id = b.tenant_id AND av.code = 'customer_available'
      LEFT JOIN ledger_accounts rs
        ON rs.tenant_id = b.tenant_id AND rs.code = 'customer_reserved'
      WHERE b.tenant_id = ${tenantId}::uuid
    `);
    const r = rows[0];
    if (!r || r.available === null || r.reserved === null) return null;
    return {
      mode: r.mode,
      available: r.available,
      reserved: r.reserved,
      minBalance: r.min_balance,
    };
  }

  /**
   * Newest first, keyset on (posted_at, id) DESC. Returns up to `limit`
   * entries with their postings.
   */
  async ledgerPage(
    tenantId: string,
    limit: number,
    cursor: LedgerCursor | null,
    kind: EntryKind | null,
  ): Promise<LedgerPageEntry[]> {
    const after = cursor
      ? Prisma.sql`AND (e.posted_at, e.id) < (
          TIMESTAMPTZ 'epoch' + ${cursor.postedAtUs}::bigint * INTERVAL '1 microsecond',
          ${cursor.id}::uuid)`
      : Prisma.empty;
    const ofKind = kind ? Prisma.sql`AND e.kind = ${kind}` : Prisma.empty;

    const entries = await this.prisma.$queryRaw<
      Array<{
        id: string;
        kind: EntryKind;
        idempotency_key: string;
        reference_type: string | null;
        reference_id: string | null;
        effective_at: Date;
        posted_at: Date;
        posted_at_us: string;
        memo: string | null;
        reverses_entry_id: string | null;
      }>
    >(Prisma.sql`
      SELECT e.id::text AS id, e.kind, e.idempotency_key, e.reference_type,
             e.reference_id, e.effective_at, e.posted_at,
             (EXTRACT(EPOCH FROM e.posted_at) * 1000000)::bigint::text AS posted_at_us,
             e.memo, e.reverses_entry_id::text AS reverses_entry_id
      FROM journal_entries e
      WHERE e.tenant_id = ${tenantId}::uuid ${ofKind} ${after}
      ORDER BY e.posted_at DESC, e.id DESC
      LIMIT ${limit}
    `);
    if (entries.length === 0) return [];

    const ids = entries.map((e) => e.id);
    const postings = await this.prisma.$queryRaw<
      Array<{ entry_id: string; code: AccountCode; amount: bigint }>
    >(Prisma.sql`
      SELECT p.entry_id::text AS entry_id, a.code, p.amount
      FROM ledger_postings p
      JOIN ledger_accounts a ON a.id = p.account_id
      WHERE p.entry_id = ANY(${ids}::uuid[])
        AND a.tenant_id = ${tenantId}::uuid
      ORDER BY p.entry_id, p.amount DESC, a.code
    `);
    const byEntry = new Map<
      string,
      Array<{ code: AccountCode; amount: bigint }>
    >();
    for (const p of postings) {
      const list = byEntry.get(p.entry_id) ?? [];
      list.push({ code: p.code, amount: p.amount });
      byEntry.set(p.entry_id, list);
    }

    return entries.map((e) => ({
      id: e.id,
      kind: e.kind,
      idempotencyKey: e.idempotency_key,
      referenceType: e.reference_type,
      referenceId: e.reference_id,
      effectiveAt: e.effective_at,
      postedAt: e.posted_at,
      postedAtUs: e.posted_at_us,
      memo: e.memo,
      reversesEntryId: e.reverses_entry_id,
      postings: byEntry.get(e.id) ?? [],
    }));
  }
}
