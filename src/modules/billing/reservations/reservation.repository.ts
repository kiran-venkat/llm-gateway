import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { DbClient } from '../db-client';
import { AccountCode } from '../ledger/ledger.types';

export const RESERVATION_TX_MAX_WAIT_MS = 10_000;
export const RESERVATION_TX_TIMEOUT_MS = 15_000;

/** Every billing transaction locks these accounts, sorted by id (plan §8). */
export const LOCKED_ACCOUNT_CODES: readonly AccountCode[] = [
  'customer_available',
  'customer_reserved',
  'revenue_usage',
  'write_off',
];

export type ReservationStatus = 'held' | 'settled' | 'released' | 'expired';

export interface LockedAccount {
  id: string;
  balance: bigint;
  minBalance: bigint | null;
}

export interface BillingDefaults {
  defaultMaxTokens: number;
  chargePartialOnProviderError: boolean;
}

export interface NewReservation {
  tenantId: string;
  apiKeyId: string;
  usageEventId: string;
  amountUcr: bigint;
  rateCardVersionId: string;
  promptTokenBound: number;
  maxOutputTokens: number;
  reserveEntryId: string;
  ttlSeconds: number;
}

export interface StoredReservation {
  id: string;
  tenantId: string;
  usageEventId: string;
  status: ReservationStatus;
  amountUcr: bigint;
  rateCardVersionId: string;
}

/**
 * All SQL for reservations and the account locks shared by reserve, settle
 * and the sweeper. Lock order in every billing transaction (plan §8):
 * the tenant's accounts (sorted by id, FOR NO KEY UPDATE) → the reservation
 * row → budgets (slice 7) → usage_period_totals.
 */
@Injectable()
export class ReservationRepository {
  constructor(private readonly prisma: PrismaService) {}

  async transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(fn, {
      maxWait: RESERVATION_TX_MAX_WAIT_MS,
      timeout: RESERVATION_TX_TIMEOUT_MS,
    });
  }

  /** Lock the tenant's settle accounts in id order; code → locked row. */
  async lockTenantAccounts(
    db: DbClient,
    tenantId: string,
  ): Promise<Map<AccountCode, LockedAccount>> {
    const rows = await db.$queryRaw<
      Array<{
        id: string;
        code: AccountCode;
        balance: bigint;
        min_balance: bigint | null;
      }>
    >(Prisma.sql`
      SELECT id::text AS id, code, balance, min_balance
      FROM ledger_accounts
      WHERE tenant_id = ${tenantId}::uuid
        AND code IN (${Prisma.join([...LOCKED_ACCOUNT_CODES])})
      ORDER BY id
      FOR NO KEY UPDATE
    `);
    return new Map(
      rows.map((r) => [
        r.code,
        { id: r.id, balance: r.balance, minBalance: r.min_balance },
      ]),
    );
  }

  /** customer_available − min_balance now (after this transaction's writes). */
  async spendable(db: DbClient, tenantId: string): Promise<bigint> {
    const rows = await db.$queryRaw<Array<{ spendable: bigint }>>(Prisma.sql`
      SELECT balance - COALESCE(min_balance, 0) AS spendable
      FROM ledger_accounts
      WHERE tenant_id = ${tenantId}::uuid AND code = 'customer_available'
    `);
    return rows[0].spendable;
  }

  async billingDefaults(
    db: DbClient,
    tenantId: string,
  ): Promise<BillingDefaults> {
    const rows = await db.$queryRaw<
      Array<{
        default_max_tokens: number;
        charge_partial_on_provider_error: boolean;
      }>
    >(Prisma.sql`
      SELECT default_max_tokens, charge_partial_on_provider_error
      FROM billing_accounts WHERE tenant_id = ${tenantId}::uuid
    `);
    if (rows.length === 0) {
      throw new Error(`billing account missing for tenant ${tenantId}`);
    }
    return {
      defaultMaxTokens: rows[0].default_max_tokens,
      chargePartialOnProviderError: rows[0].charge_partial_on_provider_error,
    };
  }

  /** INSERT a held reservation; expires_at is set from the DB clock. */
  async insert(db: DbClient, row: NewReservation): Promise<string> {
    const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      INSERT INTO reservations (
        tenant_id, api_key_id, usage_event_id, amount_ucr,
        rate_card_version_id, prompt_token_bound, max_output_tokens,
        status, expires_at, reserve_entry_id
      ) VALUES (
        ${row.tenantId}::uuid, ${row.apiKeyId}::uuid, ${row.usageEventId}::uuid,
        ${row.amountUcr}::bigint, ${row.rateCardVersionId}::uuid,
        ${row.promptTokenBound}::int, ${row.maxOutputTokens}::int,
        'held', now() + make_interval(secs => ${row.ttlSeconds}::int),
        ${row.reserveEntryId}::uuid
      )
      RETURNING id::text AS id
    `);
    return rows[0].id;
  }

  /** The reservation of one usage event, row-locked (FOR UPDATE). */
  async lockByUsageEvent(
    db: DbClient,
    usageEventId: string,
  ): Promise<StoredReservation | null> {
    const rows = await db.$queryRaw<
      Array<{
        id: string;
        tenant_id: string;
        usage_event_id: string;
        status: ReservationStatus;
        amount_ucr: bigint;
        rate_card_version_id: string;
      }>
    >(Prisma.sql`
      SELECT id::text AS id, tenant_id::text AS tenant_id,
             usage_event_id::text AS usage_event_id, status, amount_ucr,
             rate_card_version_id::text AS rate_card_version_id
      FROM reservations WHERE usage_event_id = ${usageEventId}::uuid
      FOR UPDATE
    `);
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      id: r.id,
      tenantId: r.tenant_id,
      usageEventId: r.usage_event_id,
      status: r.status,
      amountUcr: r.amount_ucr,
      rateCardVersionId: r.rate_card_version_id,
    };
  }

  /** Move a held reservation to its final status. */
  async resolve(
    db: DbClient,
    id: string,
    status: Exclude<ReservationStatus, 'held'>,
    writtenOffUcr: bigint,
  ): Promise<void> {
    await db.$executeRaw(Prisma.sql`
      UPDATE reservations
      SET status = ${status}, resolved_at = now(),
          written_off_ucr = ${writtenOffUcr}::bigint
      WHERE id = ${id}::uuid AND status = 'held'
    `);
  }

  /** Candidates for the sweeper: held and past expires_at (no lock). */
  async findExpiredHeld(
    limit: number,
    db: DbClient = this.prisma,
  ): Promise<Array<{ id: string; tenantId: string }>> {
    const rows = await db.$queryRaw<Array<{ id: string; tenant_id: string }>>(
      Prisma.sql`
        SELECT id::text AS id, tenant_id::text AS tenant_id
        FROM reservations
        WHERE status = 'held' AND expires_at < now()
        ORDER BY expires_at
        LIMIT ${limit}::int
      `,
    );
    return rows.map((r) => ({ id: r.id, tenantId: r.tenant_id }));
  }

  /**
   * One expired held reservation, row-locked and skipped if another
   * transaction holds it. Called after the tenant's accounts are locked.
   */
  async lockExpiredHeld(
    db: DbClient,
    id: string,
  ): Promise<StoredReservation | null> {
    const rows = await db.$queryRaw<
      Array<{
        tenant_id: string;
        usage_event_id: string;
        amount_ucr: bigint;
        rate_card_version_id: string;
      }>
    >(Prisma.sql`
      SELECT tenant_id::text AS tenant_id, usage_event_id::text AS usage_event_id,
             amount_ucr, rate_card_version_id::text AS rate_card_version_id
      FROM reservations
      WHERE id = ${id}::uuid AND status = 'held' AND expires_at < now()
      FOR UPDATE SKIP LOCKED
    `);
    if (rows.length === 0) return null;
    return {
      id,
      tenantId: rows[0].tenant_id,
      usageEventId: rows[0].usage_event_id,
      status: 'held',
      amountUcr: rows[0].amount_ucr,
      rateCardVersionId: rows[0].rate_card_version_id,
    };
  }
}
