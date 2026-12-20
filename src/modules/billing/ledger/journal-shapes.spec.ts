import {
  grantPostings,
  releasePostings,
  reservePostings,
  settlePostings,
} from './journal-shapes';
import { PostingInput } from './ledger.types';

function sum(postings: PostingInput[]): bigint {
  return postings.reduce((s, p) => s + p.amount, 0n);
}

function asMap(postings: PostingInput[]): Record<string, bigint> {
  return Object.fromEntries(postings.map((p) => [p.code, p.amount]));
}

describe('journal shapes (plan §3.2)', () => {
  it('grant N: Dr grants N · Cr customer_available N', () => {
    const p = grantPostings(5_000_000n);
    expect(asMap(p)).toEqual({
      grants: 5_000_000n,
      customer_available: -5_000_000n,
    });
    expect(sum(p)).toBe(0n);
  });

  it('reserve R: Dr customer_available R · Cr customer_reserved R', () => {
    expect(asMap(reservePostings(7n))).toEqual({
      customer_available: 7n,
      customer_reserved: -7n,
    });
  });

  it('release R: Dr customer_reserved R · Cr customer_available R', () => {
    expect(asMap(releasePostings(7n))).toEqual({
      customer_reserved: 7n,
      customer_available: -7n,
    });
  });

  it('settle A < R: reserved → revenue A + available R−A', () => {
    const p = settlePostings(3n, 10n);
    expect(asMap(p)).toEqual({
      customer_reserved: 10n,
      revenue_usage: -3n,
      customer_available: -7n,
    });
    expect(sum(p)).toBe(0n);
  });

  it('settle A = R leaves out the zero refund line', () => {
    expect(asMap(settlePostings(10n, 10n))).toEqual({
      customer_reserved: 10n,
      revenue_usage: -10n,
    });
  });

  it('settle A = 0 leaves out the zero revenue line', () => {
    expect(asMap(settlePostings(0n, 10n))).toEqual({
      customer_reserved: 10n,
      customer_available: -10n,
    });
  });

  it('every shape has ≥ 2 non-zero lines summing to 0 (sweep)', () => {
    for (let r = 1n; r <= 20n; r++) {
      for (let a = 0n; a <= r; a++) {
        const p = settlePostings(a, r);
        expect(sum(p)).toBe(0n);
        expect(p.length).toBeGreaterThanOrEqual(2);
        expect(p.every((x) => x.amount !== 0n)).toBe(true);
      }
    }
  });

  it.each([0n, -1n])('rejects a non-positive amount %p', (v) => {
    expect(() => grantPostings(v)).toThrow(RangeError);
    expect(() => reservePostings(v)).toThrow(RangeError);
    expect(() => releasePostings(v)).toThrow(RangeError);
    expect(() => settlePostings(0n, v)).toThrow(RangeError);
  });

  it('settle rejects A > R (overrun is slice 6) and A < 0', () => {
    expect(() => settlePostings(11n, 10n)).toThrow(/overrun/);
    expect(() => settlePostings(-1n, 10n)).toThrow(RangeError);
  });
});
