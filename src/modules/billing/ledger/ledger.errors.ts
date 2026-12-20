import { ConflictException, HttpException, HttpStatus } from '@nestjs/common';
import { formatCredits } from '../credits.util';

/**
 * Typed ledger errors. They are HttpExceptions with structured bodies, so
 * GlobalExceptionFilter formats them (error code + fields + request_id).
 */

/**
 * A posting would take an account below its min_balance (I3, the CHECK on
 * ledger_accounts). 402 `insufficient_credits`. `available` is what the
 * account could still give (balance − min_balance), `required` what the
 * posting asked for, both in µcr.
 */
export class InsufficientCreditsError extends HttpException {
  constructor(
    readonly account: string,
    readonly availableUcr: bigint,
    readonly requiredUcr: bigint,
  ) {
    super(
      {
        error: 'insufficient_credits',
        message: `Insufficient credits: ${formatCredits(requiredUcr)} required, ${formatCredits(availableUcr)} available`,
        account,
        available_credits: formatCredits(availableUcr),
        required_credits: formatCredits(requiredUcr),
      },
      HttpStatus.PAYMENT_REQUIRED,
    );
  }
}

/** Same idempotency key, different request. 409 `idempotency_conflict`. */
export class IdempotencyConflictError extends ConflictException {
  constructor(
    readonly idempotencyKey: string,
    readonly existingEntryId: string,
  ) {
    super({
      error: 'idempotency_conflict',
      message: `Idempotency key '${idempotencyKey}' was already used for a different request`,
      entry_id: existingEntryId,
    });
  }
}

export type ContentionReason =
  | 'deadlock'
  | 'serialization_failure'
  | 'transaction_timeout';

/**
 * Deadlock, serialization failure or a transaction that could not start or
 * finish in time. Safe to retry with the same idempotency key. Slice 5 does
 * not retry; the caller decides. 503 `ledger_contention`, retryable: true.
 */
export class LedgerContentionError extends HttpException {
  constructor(readonly reason: ContentionReason) {
    super(
      {
        error: 'ledger_contention',
        message: `Ledger write did not complete (${reason}); retry with the same idempotency key`,
        reason,
        retryable: true,
      },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
}

/** The caller built an invalid entry. A programming error, so a 500. */
export class LedgerValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerValidationError';
  }
}

/** The tenant has no ledger accounts yet (ensureTenantLedger not run). */
export class LedgerNotProvisionedError extends Error {
  constructor(
    readonly tenantId: string,
    readonly missing: string[],
  ) {
    super(`tenant ${tenantId} has no ledger account(s): ${missing.join(', ')}`);
    this.name = 'LedgerNotProvisionedError';
  }
}
