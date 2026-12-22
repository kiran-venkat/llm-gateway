import { Injectable } from '@nestjs/common';
import {
  BalanceDrift,
  BelowMinBalance,
  ChargeSettleMismatch,
  INVARIANT_CHECK_CODES,
  InvariantCheckCode,
  LedgerSnapshot,
  OverdueReservation,
  ReservationLedgerMismatch,
  RevenueMismatch,
  TrialBalanceMismatch,
  UnbalancedEntry,
  judgeReservationLedger,
  mapBalanceDrift,
  mapBelowMinBalance,
  mapChargeSettleMismatch,
  mapOverdueReservation,
  mapRevenueMismatch,
  mapTrialBalance,
  mapUnbalancedEntry,
  snapshotHash,
} from './invariant-checks';
import { CheckScope, InvariantsRepository } from './invariants.repository';

/** Default I5 grace: one sweeper interval (the cron runs every minute). */
export const DEFAULT_SWEEP_GRACE_SECONDS = 60;

export interface RunAllOptions extends CheckScope {
  /** I5 grace past expires_at, in seconds. */
  sweepGraceSeconds?: number;
}

export interface InvariantCheckResult {
  code: InvariantCheckCode;
  violations: unknown[];
}

export interface InvariantReport {
  ok: boolean;
  checks: InvariantCheckResult[];
}

/**
 * The billing invariants (plan §3.3, I1–I6 + trial balance + reservations
 * ↔ ledger) as read-only checks. Each method returns the violating rows; an
 * empty array means the invariant holds. Tests call them after every
 * concurrency run; slice 9's reconciliation calls them by check code.
 *
 * Several of these are already enforced by the database (I1 by deferred
 * constraint triggers, I2 by the posting trigger and the account guard, I3
 * by the CHECK and the posting trigger). The checks for those are defence
 * in depth: they catch a disabled trigger or a hand edit, not normal use.
 */
@Injectable()
export class InvariantsService {
  constructor(private readonly repo: InvariantsRepository) {}

  /** I1: every journal entry sums to 0 and has ≥ 2 postings. */
  async unbalancedEntries(scope: CheckScope = {}): Promise<UnbalancedEntry[]> {
    return (await this.repo.unbalancedEntries(scope)).map(mapUnbalancedEntry);
  }

  /** I2: every account balance = signed Σ of its postings. */
  async balanceDrift(scope: CheckScope = {}): Promise<BalanceDrift[]> {
    return (await this.repo.balanceDrift(scope)).map(mapBalanceDrift);
  }

  /** I3: available ≥ min_balance and reserved ≥ 0. */
  async belowMinBalance(scope: CheckScope = {}): Promise<BelowMinBalance[]> {
    return (await this.repo.belowMinBalance(scope)).map(mapBelowMinBalance);
  }

  /** I4: one charge per event; billable charge ⇔ one matching settle. */
  async chargeSettleMismatches(
    scope: CheckScope = {},
  ): Promise<ChargeSettleMismatch[]> {
    return (await this.repo.chargeSettleMismatches(scope)).map(
      mapChargeSettleMismatch,
    );
  }

  /** I5: no reservation held past expires_at + graceSeconds. */
  async overdueReservations(
    scope: CheckScope = {},
    graceSeconds = DEFAULT_SWEEP_GRACE_SECONDS,
  ): Promise<OverdueReservation[]> {
    return (await this.repo.overdueReservations(scope, graceSeconds)).map(
      mapOverdueReservation,
    );
  }

  /** I6: revenue_usage = Σ billable usage_charges.total_ucr, per tenant. */
  async revenueMismatches(scope: CheckScope = {}): Promise<RevenueMismatch[]> {
    return (await this.repo.revenueMismatches(scope)).map(mapRevenueMismatch);
  }

  /** Σ debit-normal balances = Σ credit-normal balances, per tenant. */
  async trialBalanceMismatches(
    scope: CheckScope = {},
  ): Promise<TrialBalanceMismatch[]> {
    return (await this.repo.trialBalanceMismatches(scope)).map(mapTrialBalance);
  }

  /** Every reservation's reserve and resolving entries match it. */
  async reservationLedgerMismatches(
    scope: CheckScope = {},
  ): Promise<ReservationLedgerMismatch[]> {
    const facts = await this.repo.reservationLedgerFacts(scope);
    const out: ReservationLedgerMismatch[] = [];
    for (const f of facts) {
      const mismatch = judgeReservationLedger(f);
      if (mismatch) out.push(mismatch);
    }
    return out;
  }

  /** I9: a hash of the books (balances by account id + entry/charge counts). */
  async snapshot(scope: CheckScope = {}): Promise<LedgerSnapshot> {
    const facts = await this.repo.snapshotFacts(scope);
    return snapshotHash(facts.accounts, facts.entries, facts.charges);
  }

  /** Every check, in a fixed order. `ok` ⇔ every check returned nothing. */
  async runAll(options: RunAllOptions = {}): Promise<InvariantReport> {
    const scope: CheckScope = { tenantId: options.tenantId, db: options.db };
    const codes = INVARIANT_CHECK_CODES;
    const checks: InvariantCheckResult[] = [
      { code: codes.I1, violations: await this.unbalancedEntries(scope) },
      { code: codes.I2, violations: await this.balanceDrift(scope) },
      { code: codes.I3, violations: await this.belowMinBalance(scope) },
      { code: codes.I4, violations: await this.chargeSettleMismatches(scope) },
      {
        code: codes.I5,
        violations: await this.overdueReservations(
          scope,
          options.sweepGraceSeconds,
        ),
      },
      { code: codes.I6, violations: await this.revenueMismatches(scope) },
      {
        code: codes.TRIAL_BALANCE,
        violations: await this.trialBalanceMismatches(scope),
      },
      {
        code: codes.RESERVATION_LEDGER,
        violations: await this.reservationLedgerMismatches(scope),
      },
    ];
    return { ok: checks.every((c) => c.violations.length === 0), checks };
  }
}
