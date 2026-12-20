import { Prisma } from '@prisma/client';
import { ContentionReason } from './ledger.errors';

/**
 * Classify database errors from ledger writes. Prisma reports a failed raw
 * statement as P2010 with the SQLSTATE in `meta.code`; errors at COMMIT
 * (deferred triggers) come back as unknown request errors with only text.
 */

export interface InsufficientBalanceDetail {
  accountId: string | null;
  code: string | null;
  balance: bigint | null;
  change: bigint | null;
  minBalance: bigint | null;
}

const CHECK_VIOLATION = '23514';
const MIN_BALANCE_CONSTRAINT = 'ledger_accounts_min_balance_check';
/** Raised by the ledger_postings_apply trigger; keep in step with the migration. */
const TRIGGER_MESSAGE =
  /insufficient balance: account=(\S+) code=(\S+) balance=(-?\d+) change=(-?\d+) min_balance=(-?\d+)/;

function sqlState(err: unknown): string | null {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    const meta = err.meta as { code?: unknown } | undefined;
    return typeof meta?.code === 'string' ? meta.code : null;
  }
  return null;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The min_balance CHECK (SQLSTATE 23514 on ledger_accounts_min_balance_check,
 * or the trigger's equivalent message). Returns what the message says about
 * the account, or null when it is some other error.
 */
export function insufficientBalanceDetail(
  err: unknown,
): InsufficientBalanceDetail | null {
  const message = messageOf(err);
  const state = sqlState(err);
  const isMinBalance =
    (state === CHECK_VIOLATION || state === null) &&
    (TRIGGER_MESSAGE.test(message) || message.includes(MIN_BALANCE_CONSTRAINT));
  if (!isMinBalance) return null;

  const m = TRIGGER_MESSAGE.exec(message);
  if (!m) {
    return {
      accountId: null,
      code: null,
      balance: null,
      change: null,
      minBalance: null,
    };
  }
  return {
    accountId: m[1],
    code: m[2],
    balance: BigInt(m[3]),
    change: BigInt(m[4]),
    minBalance: BigInt(m[5]),
  };
}

/** Deadlock / serialization failure / transaction timeout, else null. */
export function contentionReason(err: unknown): ContentionReason | null {
  const state = sqlState(err);
  if (state === '40P01') return 'deadlock';
  if (state === '40001') return 'serialization_failure';
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    // P2034: write conflict or deadlock; P2028: transaction API error
    // (could not start within maxWait, or expired).
    if (err.code === 'P2034') return 'deadlock';
    if (err.code === 'P2028') return 'transaction_timeout';
  }
  const message = messageOf(err);
  if (/deadlock detected/i.test(message)) return 'deadlock';
  if (/could not serialize access/i.test(message)) {
    return 'serialization_failure';
  }
  return null;
}
