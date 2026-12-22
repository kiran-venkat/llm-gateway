import {
  baseOfTotal,
  ceilBase,
  ceilDiv,
  ceilTotal,
  exactCum,
  rateDirection,
  rateEvent,
  RatingError,
  Tier,
  tierListError,
  tokensPerCredit,
} from './rating';

const t = (startTokens: number, ucrPer1k: number): Tier => ({
  startTokens: BigInt(startTokens),
  ucrPer1k: BigInt(ucrPer1k),
});

const zero = { tiers: [t(0, 1000)], before: 0n, tokens: 0n };

describe('rating (pure)', () => {
  describe('golden cases', () => {
    it('single tier, no markup: 100 tokens at 1.5 credits / 1k', () => {
      const lines = rateDirection(
        { tiers: [t(0, 1_500_000)], before: 0n, tokens: 100n },
        0,
      );
      expect(lines).toEqual({ base: 150_000n, markup: 0n, total: 150_000n });
    });

    it('single tier with 20% markup', () => {
      const lines = rateDirection(
        { tiers: [t(0, 1_500_000)], before: 40n, tokens: 100n },
        2000,
      );
      expect(lines).toEqual({
        base: 150_000n,
        markup: 30_000n,
        total: 180_000n,
      });
    });

    it('an event that crosses one tier boundary', () => {
      // 2 µcr/token up to 1000 tokens, then 1 µcr/token.
      const tiers = [t(0, 2000), t(1000, 1000)];
      const lines = rateDirection({ tiers, before: 900n, tokens: 200n }, 0);
      // 100 × 2 + 100 × 1
      expect(lines.total).toBe(300n);
      expect(lines.base).toBe(300n);
    });

    it('an event that crosses two tier boundaries', () => {
      const tiers = [t(0, 3000), t(100, 2000), t(200, 1000)];
      const lines = rateDirection({ tiers, before: 50n, tokens: 250n }, 0);
      // 50 × 3 + 100 × 2 + 100 × 1
      expect(lines).toEqual({ base: 450n, markup: 0n, total: 450n });
      expect(exactCum(tiers, 300n)).toBe(600_000n); // µcr/1000
    });

    it('an event that ends exactly on a tier boundary', () => {
      const tiers = [t(0, 3000), t(100, 2000)];
      expect(rateDirection({ tiers, before: 0n, tokens: 100n }, 0).total).toBe(
        300n,
      );
      expect(rateDirection({ tiers, before: 100n, tokens: 1n }, 0).total).toBe(
        2n,
      );
    });

    it('markup rounding is telescoped: sub-µcr prices still sum exactly', () => {
      // 0.5 µcr/token, 20% markup → 0.6 µcr/token billed.
      const tiers = [t(0, 500)];
      const events = [1n, 1n, 1n, 1n, 1n];
      let before = 0n;
      const totals: bigint[] = [];
      for (const tokens of events) {
        totals.push(rateDirection({ tiers, before, tokens }, 2000).total);
        before += tokens;
      }
      // cumulative ceil(0.6 T): 1, 2, 2, 3, 3
      expect(totals).toEqual([1n, 1n, 0n, 1n, 0n]);
      expect(totals.reduce((a, b) => a + b, 0n)).toBe(
        ceilTotal(tiers, 5n, 2000),
      );
    });

    it('the naive split would give a negative markup; ours does not', () => {
      // period total 2 → 3 tokens at 0.5 µcr/token, 2000 bps
      const tiers = [t(0, 500)];
      const naiveBase = ceilBase(tiers, 3n) - ceilBase(tiers, 2n);
      const total = ceilTotal(tiers, 3n, 2000) - ceilTotal(tiers, 2n, 2000);
      expect(naiveBase).toBe(1n);
      expect(total).toBe(0n);
      expect(total - naiveBase).toBe(-1n); // what we must never store

      const lines = rateDirection({ tiers, before: 2n, tokens: 1n }, 2000);
      expect(lines).toEqual({ base: 0n, markup: 0n, total: 0n });
    });

    it('0 tokens → 0 µcr on every line', () => {
      expect(rateEvent(zero, zero, 2000)).toEqual({
        inputUcr: 0n,
        outputUcr: 0n,
        markupUcr: 0n,
        totalUcr: 0n,
      });
      expect(
        rateDirection({ tiers: [t(0, 999)], before: 12_345n, tokens: 0n }, 7),
      ).toEqual({ base: 0n, markup: 0n, total: 0n });
    });

    it('rateEvent sums both directions; total = input + output + markup', () => {
      const charge = rateEvent(
        { tiers: [t(0, 500_000)], before: 0n, tokens: 10n },
        { tiers: [t(0, 1_500_000)], before: 0n, tokens: 4n },
        2000,
      );
      // mock-small seed prices: 500 / 1500 µcr per token, +20%
      expect(charge).toEqual({
        inputUcr: 5_000n,
        outputUcr: 6_000n,
        markupUcr: 2_200n,
        totalUcr: 13_200n,
      });
    });

    it('a free tier charges 0', () => {
      const tiers = [t(0, 1000), t(10, 0)];
      expect(
        rateDirection({ tiers, before: 10n, tokens: 1000n }, 5000),
      ).toEqual({ base: 0n, markup: 0n, total: 0n });
    });
  });

  describe('validation', () => {
    it.each([
      ['no tiers', [], /at least one tier/],
      ['first tier not at 0', [t(5, 10)], /first tier must start at 0/],
      ['duplicate start', [t(0, 10), t(0, 5)], /strictly increase/],
      ['unsorted starts', [t(0, 10), t(100, 5), t(50, 1)], /strictly increase/],
      ['increasing price', [t(0, 10), t(100, 11)], /must not increase/],
      ['negative price', [t(0, -1)], /negative price/],
    ])('rejects %s', (_name, tiers, message) => {
      expect(tierListError(tiers)).toMatch(message);
      expect(() => rateDirection({ tiers, before: 0n, tokens: 1n }, 0)).toThrow(
        RatingError,
      );
    });

    it('accepts equal prices across tiers (non-increasing)', () => {
      expect(tierListError([t(0, 10), t(100, 10), t(200, 3)])).toBeNull();
    });

    it.each([-1, 100_001, 1.5])('rejects markup_bps %p', (markup) => {
      expect(() => rateEvent(zero, zero, markup)).toThrow(/markup_bps/);
    });

    it('rejects negative tokens and period totals', () => {
      const tiers = [t(0, 1)];
      expect(() =>
        rateDirection({ tiers, before: -1n, tokens: 1n }, 0),
      ).toThrow(RatingError);
      expect(() =>
        rateDirection({ tiers, before: 0n, tokens: -1n }, 0),
      ).toThrow(RatingError);
    });

    it('ceilDiv rounds up and rejects bad input', () => {
      expect(ceilDiv(0n, 7n)).toBe(0n);
      expect(ceilDiv(7n, 7n)).toBe(1n);
      expect(ceilDiv(8n, 7n)).toBe(2n);
      expect(() => ceilDiv(1n, 0n)).toThrow(RatingError);
    });
  });

  describe('tokensPerCredit', () => {
    it('1e9 / ucr_per_1k as a decimal string', () => {
      expect(tokensPerCredit(500_000n)).toBe('2000');
      expect(tokensPerCredit(1_500_000n)).toBe('666.666666');
      expect(tokensPerCredit(1n)).toBe('1000000000');
      expect(tokensPerCredit(3n)).toBe('333333333.333333');
    });

    it('applies the markup when given', () => {
      expect(tokensPerCredit(500_000n, 2000)).toBe('1666.666666');
      expect(tokensPerCredit(500_000n, 10_000)).toBe('1000');
    });

    it('is null for a free tier and rejects negative prices', () => {
      expect(tokensPerCredit(0n)).toBeNull();
      expect(() => tokensPerCredit(-1n)).toThrow(RatingError);
    });
  });

  describe('property: telescoped charges are exact and order-independent', () => {
    /** mulberry32: small, seeded, deterministic. */
    function prng(seed: number): () => number {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let r = Math.imul(a ^ (a >>> 15), 1 | a);
        r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
        return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
      };
    }

    const CASES = 600;
    const rand = prng(0x5eed_4);
    const int = (min: number, max: number): number =>
      min + Math.floor(rand() * (max - min + 1));

    function randomTiers(): Tier[] {
      const count = int(1, 5);
      const tiers: Tier[] = [];
      let start = 0;
      // Mix of tiny (sub-µcr per token) and large prices.
      let price = rand() < 0.5 ? int(0, 3_000) : int(0, 5_000_000);
      for (let i = 0; i < count; i += 1) {
        tiers.push(t(start, price));
        start += int(1, 2_000);
        price = int(0, price);
      }
      return tiers;
    }

    function randomMarkup(): number {
      const pick = rand();
      if (pick < 0.1) return 0;
      if (pick < 0.2) return 100_000;
      return int(0, 100_000);
    }

    function shuffle<T>(items: T[]): T[] {
      const out = [...items];
      for (let i = out.length - 1; i > 0; i -= 1) {
        const j = int(0, i);
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    }

    function apply(
      tiers: Tier[],
      markup: number,
      startBefore: bigint,
      events: bigint[],
    ) {
      let before = startBefore;
      let base = 0n;
      let markupSum = 0n;
      let total = 0n;
      for (const tokens of events) {
        const lines = rateDirection({ tiers, before, tokens }, markup);
        expect(lines.markup).toBeGreaterThanOrEqual(0n);
        expect(lines.base).toBeGreaterThanOrEqual(0n);
        expect(lines.total).toBe(lines.base + lines.markup);
        base += lines.base;
        markupSum += lines.markup;
        total += lines.total;
        before += tokens;
      }
      return { base, markup: markupSum, total };
    }

    it(`${CASES} random cases`, () => {
      for (let c = 0; c < CASES; c += 1) {
        const tiers = randomTiers();
        const markup = randomMarkup();
        const events = Array.from({ length: int(1, 25) }, () =>
          BigInt(rand() < 0.15 ? 0 : int(1, rand() < 0.3 ? 5 : 3_000)),
        );
        const sum = events.reduce((a, b) => a + b, 0n);

        const inOrder = apply(tiers, markup, 0n, events);
        const shuffled = apply(tiers, markup, 0n, shuffle(events));

        const expectedTotal = ceilTotal(tiers, sum, markup);
        const expectedBase = baseOfTotal(expectedTotal, markup);
        for (const run of [inOrder, shuffled]) {
          expect(run.total).toBe(expectedTotal);
          expect(run.base).toBe(expectedBase);
          expect(run.markup).toBe(expectedTotal - expectedBase);
          // The base line is within 1 µcr of the exact base, rounded up.
          expect(run.base).toBeLessThanOrEqual(ceilBase(tiers, sum));
          expect(run.base).toBeGreaterThanOrEqual(ceilBase(tiers, sum) - 1n);
        }
        if (markup === 0) {
          expect(inOrder.base).toBe(ceilBase(tiers, sum));
        }
      }
    });
  });
});
