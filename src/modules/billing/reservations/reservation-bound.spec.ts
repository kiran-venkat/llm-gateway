import { rateEvent, Tier } from '../rating/rating';
import { promptTokenBound, reservationBound } from './reservation-bound';

/** Deterministic PRNG (mulberry32) so the property test is reproducible. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(next: () => number, min: number, max: number): number {
  return min + Math.floor(next() * (max - min + 1));
}

/** A random valid tier list: starts at 0, strictly increasing starts, non-increasing prices. */
function randomTiers(next: () => number): Tier[] {
  const count = randInt(next, 1, 4);
  const tiers: Tier[] = [];
  let start = 0n;
  let price = BigInt(randInt(next, 0, 2_000_000));
  for (let i = 0; i < count; i += 1) {
    tiers.push({ startTokens: start, ucrPer1k: price });
    start += BigInt(randInt(next, 1, 5_000));
    price = price > 0n ? BigInt(randInt(next, 0, Number(price))) : 0n;
  }
  return tiers;
}

describe('promptTokenBound (D6)', () => {
  it('counts UTF-8 bytes, not characters, plus 8 per message', () => {
    // 'é' is 2 bytes in UTF-8; 'hello' is 5.
    expect(promptTokenBound([{ content: 'hello' }, { content: 'é' }])).toBe(
      5 + 8 + 2 + 8,
    );
  });

  it('is 0 for no messages', () => {
    expect(promptTokenBound([])).toBe(0);
  });
});

describe('reservationBound', () => {
  const tiers = {
    input: [{ startTokens: 0n, ucrPer1k: 500_000n }],
    output: [{ startTokens: 0n, ucrPer1k: 1_500_000n }],
  };
  const zero = { inputBefore: 0n, outputBefore: 0n };

  it('prices the bound tokens with markup, plus 1 µcr per direction', () => {
    // (100 × 500 000 + 50 × 1 500 000) / 1000 = 125 000 µcr; with 20% markup
    // 150 000 µcr; plus 1 µcr for each of the two directions.
    expect(reservationBound(tiers, zero, 100, 50, 2000)).toBe(150_002n);
  });

  it('is at least 1 µcr per direction even for empty bounds', () => {
    expect(reservationBound(tiers, zero, 0, 0, 0)).toBe(2n);
  });
});

describe('reservationBound is an upper bound on the settle charge (property, seeded)', () => {
  it('for any actual tokens ≤ the bounds and any totals ≥ the reserve-time totals, charge ≤ reservation (600 cases)', () => {
    const next = prng(20261220);
    for (let i = 0; i < 600; i += 1) {
      const input = randomTiers(next);
      const output = randomTiers(next);
      const markupBps = randInt(next, 0, 5_000);
      const before = {
        inputBefore: BigInt(randInt(next, 0, 20_000)),
        outputBefore: BigInt(randInt(next, 0, 20_000)),
      };
      const promptBound = randInt(next, 0, 3_000);
      const maxOutput = randInt(next, 0, 3_000);
      const reserved = reservationBound(
        { input, output },
        before,
        promptBound,
        maxOutput,
        markupBps,
      );

      // Settle-time totals only grow after the reservation was priced.
      const settleBefore = {
        inputBefore: before.inputBefore + BigInt(randInt(next, 0, 50_000)),
        outputBefore: before.outputBefore + BigInt(randInt(next, 0, 50_000)),
      };
      const actualPrompt = randInt(next, 0, promptBound);
      const actualCompletion = randInt(next, 0, maxOutput);
      const charge = rateEvent(
        {
          tiers: input,
          before: settleBefore.inputBefore,
          tokens: BigInt(actualPrompt),
        },
        {
          tiers: output,
          before: settleBefore.outputBefore,
          tokens: BigInt(actualCompletion),
        },
        markupBps,
      ).totalUcr;

      if (charge > reserved) {
        throw new Error(
          `case ${i}: charge ${charge} exceeds reservation ${reserved}`,
        );
      }
      expect(charge).toBeLessThanOrEqual(reserved);
    }
  });
});
