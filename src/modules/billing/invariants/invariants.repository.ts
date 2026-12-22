import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { DbClient } from '../db-client';
import {
  RawBalanceDrift,
  RawBelowMinBalance,
  RawChargeSettleMismatch,
  RawOverdueReservation,
  RawReservationLedger,
  RawRevenueMismatch,
  RawTrialBalance,
  RawUnbalancedEntry,
} from './invariant-checks';

/** Where a check runs and how far it looks. */
export interface CheckScope {
  /** Narrow to one tenant; omit for every tenant (reconciliation). */
  tenantId?: string;
  /** Run on this client (e.g. inside a transaction); default the pool. */
  db?: DbClient;
}

/**
 * Read-only SQL for the billing invariants (plan §3.3). Every query takes an
 * optional tenant filter: these checks are the one place in billing that may
 * deliberately run across all tenants, because reconciliation (slice 9)
 * audits the whole ledger. Nothing here writes.
 */
@Injectable()
export class InvariantsRepository {
  constructor(private readonly prisma: PrismaService) {}

  private db(scope: CheckScope): DbClient {
    return scope.db ?? this.prisma;
  }

  private tenantFilter(column: Prisma.Sql, tenantId?: string): Prisma.Sql {
    return tenantId
      ? Prisma.sql`AND ${column} = ${tenantId}::uuid`
      : Prisma.empty;
  }

  /** I1: entries that do not sum to 0 or have fewer than 2 postings. */
  async unbalancedEntries(scope: CheckScope): Promise<RawUnbalancedEntry[]> {
    return this.db(scope).$queryRaw<RawUnbalancedEntry[]>(Prisma.sql`
      SELECT e.id::text AS entry_id, e.tenant_id::text AS tenant_id,
             count(p.id) AS n, COALESCE(sum(p.amount), 0)::bigint AS total
      FROM journal_entries e
      LEFT JOIN ledger_postings p ON p.entry_id = e.id
      WHERE true ${this.tenantFilter(Prisma.sql`e.tenant_id`, scope.tenantId)}
      GROUP BY e.id, e.tenant_id
      HAVING count(p.id) < 2 OR COALESCE(sum(p.amount), 0) <> 0
      ORDER BY e.id
    `);
  }

  /** I2: accounts whose cached balance ≠ signed Σ postings (normal side). */
  async balanceDrift(scope: CheckScope): Promise<RawBalanceDrift[]> {
    return this.db(scope).$queryRaw<RawBalanceDrift[]>(Prisma.sql`
      SELECT a.id::text AS account_id, a.tenant_id::text AS tenant_id, a.code,
             a.balance, s.expected
      FROM ledger_accounts a
      CROSS JOIN LATERAL (
        SELECT (CASE a.normal_side WHEN 'debit' THEN 1 ELSE -1 END
                * COALESCE(sum(p.amount), 0))::bigint AS expected
        FROM ledger_postings p WHERE p.account_id = a.id
      ) s
      WHERE a.balance <> s.expected
        ${this.tenantFilter(Prisma.sql`a.tenant_id`, scope.tenantId)}
      ORDER BY a.tenant_id, a.code
    `);
  }

  /**
   * I3: customer_available below its min_balance, or customer_reserved
   * below 0. min_balance is NULL only for accounts with no floor.
   */
  async belowMinBalance(scope: CheckScope): Promise<RawBelowMinBalance[]> {
    return this.db(scope).$queryRaw<RawBelowMinBalance[]>(Prisma.sql`
      SELECT a.id::text AS account_id, a.tenant_id::text AS tenant_id, a.code,
             a.balance,
             (CASE a.code WHEN 'customer_reserved'
                THEN GREATEST(COALESCE(a.min_balance, 0), 0)
                ELSE a.min_balance END)::bigint AS min_balance
      FROM ledger_accounts a
      WHERE a.code IN ('customer_available', 'customer_reserved')
        AND (
          (a.code = 'customer_available' AND a.min_balance IS NOT NULL
             AND a.balance < a.min_balance)
          OR (a.code = 'customer_reserved'
             AND a.balance < GREATEST(COALESCE(a.min_balance, 0), 0))
        )
        ${this.tenantFilter(Prisma.sql`a.tenant_id`, scope.tenantId)}
      ORDER BY a.tenant_id, a.code
    `);
  }

  /**
   * I4: every usage event has exactly one charge (the PK makes "more than
   * one" impossible, so only "none" is checked), every billable charge links
   * a settle journal whose revenue_usage credit equals total_ucr, and no
   * non-billable charge has a settle journal.
   */
  async chargeSettleMismatches(
    scope: CheckScope,
  ): Promise<RawChargeSettleMismatch[]> {
    const eventTenant = this.tenantFilter(
      Prisma.sql`e.tenant_id`,
      scope.tenantId,
    );
    const chargeTenant = this.tenantFilter(
      Prisma.sql`c.tenant_id`,
      scope.tenantId,
    );
    return this.db(scope).$queryRaw<RawChargeSettleMismatch[]>(Prisma.sql`
      SELECT e.id::text AS usage_event_id, e.tenant_id::text AS tenant_id,
             'missing_charge' AS problem,
             NULL::bigint AS total_ucr, NULL::bigint AS revenue_credit
      FROM usage_events e
      LEFT JOIN usage_charges c ON c.usage_event_id = e.id
      WHERE c.usage_event_id IS NULL ${eventTenant}

      UNION ALL

      SELECT c.usage_event_id::text, c.tenant_id::text,
             CASE WHEN c.journal_entry_id IS NULL THEN 'no_settle_journal'
                  WHEN j.kind <> 'settle' THEN 'journal_not_settle'
                  ELSE 'revenue_credit_mismatch' END,
             c.total_ucr, r.revenue_credit
      FROM usage_charges c
      LEFT JOIN journal_entries j ON j.id = c.journal_entry_id
      LEFT JOIN LATERAL (
        SELECT (-COALESCE(sum(p.amount), 0))::bigint AS revenue_credit
        FROM ledger_postings p
        JOIN ledger_accounts a ON a.id = p.account_id
        WHERE p.entry_id = c.journal_entry_id AND a.code = 'revenue_usage'
      ) r ON true
      WHERE c.billable
        AND (c.journal_entry_id IS NULL OR j.kind <> 'settle'
             OR r.revenue_credit <> c.total_ucr)
        ${chargeTenant}

      UNION ALL

      SELECT c.usage_event_id::text, c.tenant_id::text,
             'non_billable_settled', c.total_ucr, NULL::bigint
      FROM usage_charges c
      WHERE NOT c.billable
        AND (c.journal_entry_id IS NOT NULL OR EXISTS (
          SELECT 1 FROM journal_entries s
          WHERE s.idempotency_key = 'settle:' || c.usage_event_id::text))
        ${chargeTenant}

      ORDER BY 1, 3
    `);
  }

  /** I5: held reservations past expires_at + graceSeconds. */
  async overdueReservations(
    scope: CheckScope,
    graceSeconds: number,
  ): Promise<RawOverdueReservation[]> {
    return this.db(scope).$queryRaw<RawOverdueReservation[]>(Prisma.sql`
      SELECT r.id::text AS id, r.tenant_id::text AS tenant_id,
             r.usage_event_id::text AS usage_event_id, r.expires_at
      FROM reservations r
      WHERE r.status = 'held'
        AND r.expires_at + make_interval(secs => ${graceSeconds}::int) < now()
        ${this.tenantFilter(Prisma.sql`r.tenant_id`, scope.tenantId)}
      ORDER BY r.expires_at
    `);
  }

  /** I6: revenue_usage balance ≠ Σ billable usage_charges.total_ucr. */
  async revenueMismatches(scope: CheckScope): Promise<RawRevenueMismatch[]> {
    return this.db(scope).$queryRaw<RawRevenueMismatch[]>(Prisma.sql`
      SELECT a.tenant_id::text AS tenant_id, a.balance AS revenue,
             COALESCE(c.total, 0)::bigint AS charges
      FROM ledger_accounts a
      LEFT JOIN (
        SELECT tenant_id, sum(total_ucr) AS total
        FROM usage_charges WHERE billable GROUP BY tenant_id
      ) c ON c.tenant_id = a.tenant_id
      WHERE a.code = 'revenue_usage'
        AND a.balance <> COALESCE(c.total, 0)
        ${this.tenantFilter(Prisma.sql`a.tenant_id`, scope.tenantId)}
      ORDER BY a.tenant_id
    `);
  }

  /** Trial balance: Σ debit-normal balances ≠ Σ credit-normal balances. */
  async trialBalanceMismatches(scope: CheckScope): Promise<RawTrialBalance[]> {
    return this.db(scope).$queryRaw<RawTrialBalance[]>(Prisma.sql`
      SELECT a.tenant_id::text AS tenant_id,
             COALESCE(sum(a.balance) FILTER (WHERE a.normal_side = 'debit'), 0)::bigint AS debits,
             COALESCE(sum(a.balance) FILTER (WHERE a.normal_side = 'credit'), 0)::bigint AS credits
      FROM ledger_accounts a
      WHERE true ${this.tenantFilter(Prisma.sql`a.tenant_id`, scope.tenantId)}
      GROUP BY a.tenant_id
      HAVING COALESCE(sum(a.balance) FILTER (WHERE a.normal_side = 'debit'), 0)
          <> COALESCE(sum(a.balance) FILTER (WHERE a.normal_side = 'credit'), 0)
      ORDER BY a.tenant_id
    `);
  }

  /**
   * Per reservation: its reserve entry and the settle / release / expire
   * entries keyed to it, with the customer_reserved and write_off amounts
   * of each. Judged by judgeReservationLedger().
   */
  async reservationLedgerFacts(
    scope: CheckScope,
  ): Promise<RawReservationLedger[]> {
    return this.db(scope).$queryRaw<RawReservationLedger[]>(Prisma.sql`
      WITH res AS (
        SELECT r.* FROM reservations r
        WHERE true ${this.tenantFilter(Prisma.sql`r.tenant_id`, scope.tenantId)}
      ),
      keyed AS (
        SELECT res.id AS reservation_id, k.role, j.id AS entry_id
        FROM res
        CROSS JOIN LATERAL (VALUES
          ('settle', 'settle:' || res.usage_event_id::text),
          ('release', 'release:' || res.usage_event_id::text),
          ('expire', 'expire:' || res.id::text)
        ) AS k(role, key)
        JOIN journal_entries j ON j.idempotency_key = k.key
      ),
      amounts AS (
        SELECT keyed.reservation_id, keyed.role,
               count(DISTINCT keyed.entry_id) AS n,
               sum(p.amount) FILTER (WHERE a.code = 'customer_reserved') AS reserved_amt,
               sum(p.amount) FILTER (WHERE a.code = 'write_off') AS write_off_amt
        FROM keyed
        JOIN ledger_postings p ON p.entry_id = keyed.entry_id
        JOIN ledger_accounts a ON a.id = p.account_id
        GROUP BY keyed.reservation_id, keyed.role
      )
      SELECT res.id::text AS id, res.tenant_id::text AS tenant_id,
             res.usage_event_id::text AS usage_event_id, res.status,
             res.amount_ucr, res.written_off_ucr,
             (re.kind = 'reserve'
               AND re.reference_id = res.usage_event_id::text
               AND re.idempotency_key = 'reserve:' || res.usage_event_id::text)
               IS TRUE AS reserve_entry_ok,
             rp.reserved_amt::bigint AS reserve_reserved_amt,
             COALESCE(s.n, 0)::bigint AS settle_n,
             COALESCE(rl.n, 0)::bigint AS release_n,
             COALESCE(x.n, 0)::bigint AS expire_n,
             s.reserved_amt::bigint AS settle_reserved_amt,
             s.write_off_amt::bigint AS settle_write_off_amt,
             rl.reserved_amt::bigint AS release_reserved_amt,
             x.reserved_amt::bigint AS expire_reserved_amt
      FROM res
      LEFT JOIN journal_entries re ON re.id = res.reserve_entry_id
      LEFT JOIN LATERAL (
        SELECT sum(p.amount) FILTER (WHERE a.code = 'customer_reserved') AS reserved_amt
        FROM ledger_postings p JOIN ledger_accounts a ON a.id = p.account_id
        WHERE p.entry_id = res.reserve_entry_id
      ) rp ON true
      LEFT JOIN amounts s ON s.reservation_id = res.id AND s.role = 'settle'
      LEFT JOIN amounts rl ON rl.reservation_id = res.id AND rl.role = 'release'
      LEFT JOIN amounts x ON x.reservation_id = res.id AND x.role = 'expire'
      ORDER BY res.id
    `);
  }

  /** Accounts ordered by id, with the entry and charge counts (snapshot). */
  async snapshotFacts(scope: CheckScope): Promise<{
    accounts: Array<{ id: string; balance: bigint }>;
    entries: number;
    charges: number;
  }> {
    const db = this.db(scope);
    const accounts = await db.$queryRaw<Array<{ id: string; balance: bigint }>>(
      Prisma.sql`
        SELECT a.id::text AS id, a.balance FROM ledger_accounts a
        WHERE true ${this.tenantFilter(Prisma.sql`a.tenant_id`, scope.tenantId)}
        ORDER BY a.id
      `,
    );
    const [counts] = await db.$queryRaw<
      Array<{ entries: bigint; charges: bigint }>
    >(Prisma.sql`
      SELECT
        (SELECT count(*) FROM journal_entries e
          WHERE true ${this.tenantFilter(Prisma.sql`e.tenant_id`, scope.tenantId)}) AS entries,
        (SELECT count(*) FROM usage_charges c
          WHERE true ${this.tenantFilter(Prisma.sql`c.tenant_id`, scope.tenantId)}) AS charges
    `);
    return {
      accounts,
      entries: Number(counts.entries),
      charges: Number(counts.charges),
    };
  }
}
