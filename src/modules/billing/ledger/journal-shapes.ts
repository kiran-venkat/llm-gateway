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
