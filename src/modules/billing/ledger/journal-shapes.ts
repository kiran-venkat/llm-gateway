import { PostingInput } from './ledger.types';

/**
 * Journal shapes from plan §3.2 as pure functions that return posting lists
 * (+ debit, − credit). Every list sums to 0 and has no zero lines. Only
 * `grantPostings` is wired to an API in slice 5; slice 6 uses the rest.
 */

function requirePositive(name: string, value: bigint): void {
  if (value <= 0n) {
    throw new RangeError(`${name} must be > 0 µcr, got ${value}`);
  }
}

/** Grant / top-up N: Dr grants N · Cr customer_available N. */
export function grantPostings(amount: bigint): PostingInput[] {
  requirePositive('grant amount', amount);
  return [
    { code: 'grants', amount },
    { code: 'customer_available', amount: -amount },
  ];
}

/** Reserve R: Dr customer_available R · Cr customer_reserved R. */
export function reservePostings(reserved: bigint): PostingInput[] {
  requirePositive('reservation', reserved);
  return [
    { code: 'customer_available', amount: reserved },
    { code: 'customer_reserved', amount: -reserved },
  ];
}

/** Release R: Dr customer_reserved R · Cr customer_available R. */
export function releasePostings(reserved: bigint): PostingInput[] {
  requirePositive('reservation', reserved);
  return [
    { code: 'customer_reserved', amount: reserved },
    { code: 'customer_available', amount: -reserved },
  ];
}

/**
 * Settle A ≤ R: Dr customer_reserved R · Cr revenue_usage A ·
 * Cr customer_available R−A. A zero line is left out (A = 0 or A = R).
 * The overrun shape (A > R) is slice 6's and is rejected here.
 */
export function settlePostings(
  charged: bigint,
  reserved: bigint,
): PostingInput[] {
  requirePositive('reservation', reserved);
  if (charged < 0n) {
    throw new RangeError(`charge must be >= 0 µcr, got ${charged}`);
  }
  if (charged > reserved) {
    throw new RangeError(
      `charge ${charged} exceeds reservation ${reserved}: use the overrun shape`,
    );
  }
  const postings: PostingInput[] = [
    { code: 'customer_reserved', amount: reserved },
  ];
  if (charged > 0n) {
    postings.push({ code: 'revenue_usage', amount: -charged });
  }
  const unused = reserved - charged;
  if (unused > 0n) {
    postings.push({ code: 'customer_available', amount: -unused });
  }
  return postings;
}

/**
 * Settle with overrun (A > R, held reservation): Dr customer_reserved R ·
 * Dr customer_available F · Dr write_off W · Cr revenue_usage A, where
 * F + W = A − R (F is headroom, W is what the tenant cannot pay). Zero lines
 * are left out.
 */
export function overrunSettlePostings(
  charged: bigint,
  reserved: bigint,
  fromAvailable: bigint,
  writtenOff: bigint,
): PostingInput[] {
  requirePositive('reservation', reserved);
  requirePositive('charge', charged);
  if (fromAvailable < 0n || writtenOff < 0n) {
    throw new RangeError('overrun amounts must be >= 0 µcr');
  }
  if (reserved + fromAvailable + writtenOff !== charged) {
    throw new RangeError(
      `overrun does not balance: ${reserved} + ${fromAvailable} + ${writtenOff} != ${charged}`,
    );
  }
  const postings: PostingInput[] = [
    { code: 'customer_reserved', amount: reserved },
  ];
  if (fromAvailable > 0n) {
    postings.push({ code: 'customer_available', amount: fromAvailable });
  }
  if (writtenOff > 0n) postings.push({ code: 'write_off', amount: writtenOff });
  postings.push({ code: 'revenue_usage', amount: -charged });
  return postings;
}

/**
 * Settle with no held reservation (none, or expired): Dr customer_available
 * F · Dr write_off W · Cr revenue_usage A, F + W = A. Zero lines are left out.
 */
export function directSettlePostings(
  charged: bigint,
  fromAvailable: bigint,
  writtenOff: bigint,
): PostingInput[] {
  requirePositive('charge', charged);
  if (fromAvailable < 0n || writtenOff < 0n) {
    throw new RangeError('direct settle amounts must be >= 0 µcr');
  }
  if (fromAvailable + writtenOff !== charged) {
    throw new RangeError(
      `direct settle does not balance: ${fromAvailable} + ${writtenOff} != ${charged}`,
    );
  }
  const postings: PostingInput[] = [];
  if (fromAvailable > 0n) {
    postings.push({ code: 'customer_available', amount: fromAvailable });
  }
  if (writtenOff > 0n) postings.push({ code: 'write_off', amount: writtenOff });
  postings.push({ code: 'revenue_usage', amount: -charged });
  return postings;
}
