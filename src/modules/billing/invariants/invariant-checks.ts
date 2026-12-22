import { createHash } from 'crypto';

/**
 * Stable check codes for the billing invariants (plan §3.3). Slice 9's
 * reconciliation stores them in `recon_findings.check_code`, so never
 * rename one; add a new code instead.
 */
export const INVARIANT_CHECK_CODES = {
  I1: 'I1_unbalanced_entry',
  I2: 'I2_balance_drift',
  I3: 'I3_below_min_balance',
  I4: 'I4_charge_settle_mismatch',
  I5: 'I5_reservation_overdue',
  I6: 'I6_revenue_mismatch',
  TRIAL_BALANCE: 'trial_balance_mismatch',
  RESERVATION_LEDGER: 'reservation_ledger_mismatch',
} as const;
export type InvariantCheckCode =
  (typeof INVARIANT_CHECK_CODES)[keyof typeof INVARIANT_CHECK_CODES];

// ── Result rows (empty array = the invariant holds) ─────────────────────────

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

/** I3: a customer account below its floor (available < min, reserved < 0). */
export interface BelowMinBalance {
  accountId: string;
  tenantId: string;
  code: string;
  balance: bigint;
  minBalance: bigint;
}

export const CHARGE_SETTLE_PROBLEMS = [
  /** The usage event has no usage_charges row. */
  'missing_charge',
  /** A billable charge with no journal_entry_id. */
  'no_settle_journal',
  /** A billable charge linked to a journal that is not a settle entry. */
  'journal_not_settle',
  /** The settle journal's revenue_usage credit ≠ the charge's total_ucr. */
  'revenue_credit_mismatch',
  /** A non-billable charge that links a journal or has a settle entry. */
  'non_billable_settled',
] as const;
export type ChargeSettleProblem = (typeof CHARGE_SETTLE_PROBLEMS)[number];

/** I4: one usage event / charge that breaks "one charge, one settle". */
export interface ChargeSettleMismatch {
  usageEventId: string;
  tenantId: string;
  problem: ChargeSettleProblem;
  /** The charge's total_ucr (null when there is no charge). */
  totalUcr: bigint | null;
  /** Σ revenue_usage credit of the linked journal (null when none). */
  revenueCreditUcr: bigint | null;
}

/** I5: a reservation still held past expires_at + the sweep grace. */
export interface OverdueReservation {
  reservationId: string;
  tenantId: string;
  usageEventId: string;
  expiresAt: Date;
}

/** I6: a tenant whose revenue_usage ≠ Σ billable usage_charges.total_ucr. */
export interface RevenueMismatch {
  tenantId: string;
  revenueUcr: bigint;
  billableChargesUcr: bigint;
}

/** Trial balance: Σ debit-normal balances ≠ Σ credit-normal balances. */
export interface TrialBalanceMismatch {
  tenantId: string;
  debitNormalUcr: bigint;
  creditNormalUcr: bigint;
}

export const RESERVATION_LEDGER_PROBLEMS = [
  /** The reserve entry is missing, not kind 'reserve', or for another event. */
  'reserve_entry_mismatch',
  /** The reserve entry's customer_reserved credit ≠ amount_ucr. */
  'reserve_amount_mismatch',
  /** A held reservation already has a settle, release or expire entry. */
  'held_but_resolved_in_ledger',
  /** settled: not exactly one settle entry (and no release/expire). */
  'settled_entry_count',
  /** settled: the settle entry's customer_reserved debit ≠ amount_ucr. */
  'settled_amount_mismatch',
  /** settled: the settle entry's write_off debit ≠ written_off_ucr. */
  'written_off_mismatch',
  /** released: not exactly one release entry (and no settle/expire). */
  'released_entry_count',
  /** released: the release entry's customer_reserved debit ≠ amount_ucr. */
  'released_amount_mismatch',
  /** expired: not exactly one expire entry, or also a release entry. */
  'expired_entry_count',
  /** expired: the expire entry's customer_reserved debit ≠ amount_ucr. */
  'expired_amount_mismatch',
  /** expired: a late direct settle that still touched customer_reserved. */
  'expired_direct_settle_touched_reserved',
] as const;
export type ReservationLedgerProblem =
  (typeof RESERVATION_LEDGER_PROBLEMS)[number];

/** Reservations ↔ ledger: a reservation whose journal entries don't match. */
export interface ReservationLedgerMismatch {
  reservationId: string;
  tenantId: string;
  usageEventId: string;
  status: string;
  problems: ReservationLedgerProblem[];
}

/** I9 support: a fingerprint of the books. Equal hashes ⇔ equal books. */
export interface LedgerSnapshot {
  hash: string;
  accounts: number;
  entries: number;
  charges: number;
}

// ── Raw rows as the SQL returns them, and their mapping ────────────────────

export interface RawUnbalancedEntry {
  entry_id: string;
  tenant_id: string;
  n: bigint;
  total: bigint;
}

export function mapUnbalancedEntry(r: RawUnbalancedEntry): UnbalancedEntry {
  return {
    entryId: r.entry_id,
    tenantId: r.tenant_id,
    postingCount: Number(r.n),
    sum: r.total,
  };
}

export interface RawBalanceDrift {
  account_id: string;
  tenant_id: string;
  code: string;
  balance: bigint;
  expected: bigint;
}

export function mapBalanceDrift(r: RawBalanceDrift): BalanceDrift {
  return {
    accountId: r.account_id,
    tenantId: r.tenant_id,
    code: r.code,
    balance: r.balance,
    expected: r.expected,
  };
}

export interface RawBelowMinBalance {
  account_id: string;
  tenant_id: string;
  code: string;
  balance: bigint;
  min_balance: bigint;
}

export function mapBelowMinBalance(r: RawBelowMinBalance): BelowMinBalance {
  return {
    accountId: r.account_id,
    tenantId: r.tenant_id,
    code: r.code,
    balance: r.balance,
    minBalance: r.min_balance,
  };
}

export interface RawChargeSettleMismatch {
  usage_event_id: string;
  tenant_id: string;
  problem: string;
  total_ucr: bigint | null;
  revenue_credit: bigint | null;
}

function isOneOf<T extends string>(
  values: readonly T[],
  value: string,
): value is T {
  return (values as readonly string[]).includes(value);
}

export function mapChargeSettleMismatch(
  r: RawChargeSettleMismatch,
): ChargeSettleMismatch {
  if (!isOneOf(CHARGE_SETTLE_PROBLEMS, r.problem)) {
    throw new Error(`unknown I4 problem '${r.problem}'`);
  }
  return {
    usageEventId: r.usage_event_id,
    tenantId: r.tenant_id,
    problem: r.problem,
    totalUcr: r.total_ucr,
    revenueCreditUcr: r.revenue_credit,
  };
}

export interface RawOverdueReservation {
  id: string;
  tenant_id: string;
  usage_event_id: string;
  expires_at: Date;
}

export function mapOverdueReservation(
  r: RawOverdueReservation,
): OverdueReservation {
  return {
    reservationId: r.id,
    tenantId: r.tenant_id,
    usageEventId: r.usage_event_id,
    expiresAt: r.expires_at,
  };
}

export interface RawRevenueMismatch {
  tenant_id: string;
  revenue: bigint;
  charges: bigint;
}

export function mapRevenueMismatch(r: RawRevenueMismatch): RevenueMismatch {
  return {
    tenantId: r.tenant_id,
    revenueUcr: r.revenue,
    billableChargesUcr: r.charges,
  };
}

export interface RawTrialBalance {
  tenant_id: string;
  debits: bigint;
  credits: bigint;
}

export function mapTrialBalance(r: RawTrialBalance): TrialBalanceMismatch {
  return {
    tenantId: r.tenant_id,
    debitNormalUcr: r.debits,
    creditNormalUcr: r.credits,
  };
}

/** Per reservation: the facts the reservations ↔ ledger check judges. */
export interface RawReservationLedger {
  id: string;
  tenant_id: string;
  usage_event_id: string;
  status: string;
  amount_ucr: bigint;
  written_off_ucr: bigint;
  /** True when the reserve entry is kind 'reserve' for this usage event. */
  reserve_entry_ok: boolean;
  /** Σ customer_reserved postings of the reserve entry (credit = negative). */
  reserve_reserved_amt: bigint | null;
  settle_n: bigint;
  release_n: bigint;
  expire_n: bigint;
  /** Σ customer_reserved postings of the settle:{event} entry, if any. */
  settle_reserved_amt: bigint | null;
  /** Σ write_off postings of the settle:{event} entry, if any. */
  settle_write_off_amt: bigint | null;
  release_reserved_amt: bigint | null;
  expire_reserved_amt: bigint | null;
}

/**
 * Judge one reservation against its journal entries. Pure, so every branch
 * is unit tested. Entry keys: `reserve:{event}`, `settle:{event}`,
 * `release:{event}`, `expire:{reservation}`. An expired reservation may also
 * have a `settle:{event}` entry: the event arrived after the sweep and was
 * settled directly from available (plan §4.7), which must not touch
 * customer_reserved.
 */
export function judgeReservationLedger(
  r: RawReservationLedger,
): ReservationLedgerMismatch | null {
  const problems: ReservationLedgerProblem[] = [];
  const settleN = Number(r.settle_n);
  const releaseN = Number(r.release_n);
  const expireN = Number(r.expire_n);
  const amount = r.amount_ucr;

  if (!r.reserve_entry_ok) problems.push('reserve_entry_mismatch');
  if (r.reserve_reserved_amt !== -amount) {
    problems.push('reserve_amount_mismatch');
  }

  switch (r.status) {
    case 'held':
      if (settleN + releaseN + expireN > 0) {
        problems.push('held_but_resolved_in_ledger');
      }
      break;
    case 'settled':
      if (settleN !== 1 || releaseN !== 0 || expireN !== 0) {
        problems.push('settled_entry_count');
      } else {
        if (r.settle_reserved_amt !== amount) {
          problems.push('settled_amount_mismatch');
        }
        if ((r.settle_write_off_amt ?? 0n) !== r.written_off_ucr) {
          problems.push('written_off_mismatch');
        }
      }
      break;
    case 'released':
      if (releaseN !== 1 || settleN !== 0 || expireN !== 0) {
        problems.push('released_entry_count');
      } else if (r.release_reserved_amt !== amount) {
        problems.push('released_amount_mismatch');
      }
      break;
    case 'expired':
      if (expireN !== 1 || releaseN !== 0 || settleN > 1) {
        problems.push('expired_entry_count');
      } else {
        if (r.expire_reserved_amt !== amount) {
          problems.push('expired_amount_mismatch');
        }
        if (settleN === 1 && (r.settle_reserved_amt ?? 0n) !== 0n) {
          problems.push('expired_direct_settle_touched_reserved');
        }
      }
      break;
    default:
      // The status CHECK makes this unreachable; report rather than ignore.
      problems.push('reserve_entry_mismatch');
  }

  if (problems.length === 0) return null;
  return {
    reservationId: r.id,
    tenantId: r.tenant_id,
    usageEventId: r.usage_event_id,
    status: r.status,
    problems,
  };
}

/**
 * SHA-256 over the ordered (account id, balance) rows plus the entry and
 * charge counts. The caller passes rows ordered by account id.
 */
export function snapshotHash(
  accounts: ReadonlyArray<{ id: string; balance: bigint }>,
  entries: number,
  charges: number,
): LedgerSnapshot {
  const hash = createHash('sha256');
  for (const a of accounts) hash.update(`${a.id}:${a.balance.toString()}\n`);
  hash.update(`entries:${entries}\ncharges:${charges}\n`);
  return {
    hash: hash.digest('hex'),
    accounts: accounts.length,
    entries,
    charges,
  };
}
