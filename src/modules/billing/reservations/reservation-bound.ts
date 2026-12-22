import { rateEvent, Tier } from '../rating/rating';

/** Per-message overhead added to the prompt bound (plan D6). */
export const PROMPT_BYTES_PER_MESSAGE = 8;

/**
 * Upper bound on the prompt tokens of a request (plan D6): UTF-8 bytes of
 * every message's content, plus 8 per message. A byte-level tokenizer never
 * emits more tokens than bytes, so this never under-reserves.
 */
export function promptTokenBound(
  messages: ReadonlyArray<{ content: string }>,
): number {
  let bytes = 0;
  for (const message of messages) {
    bytes +=
      Buffer.byteLength(message.content, 'utf8') + PROMPT_BYTES_PER_MESSAGE;
  }
  return bytes;
}

/** Both directions' tiers of one priced (provider, model), µcr per 1k tokens. */
export interface ReservationTiers {
  input: readonly Tier[];
  output: readonly Tier[];
}

/** Period-to-date tokens (per direction) before the event being reserved. */
export interface PeriodBefore {
  inputBefore: bigint;
  outputBefore: bigint;
}

/**
 * The reservation R for one request, in µcr: the bound tokens priced on top
 * of the current period totals, plus 1 µcr per direction for telescoped
 * rounding (plan §8, 6a).
 *
 * Why this is an upper bound for the settle charge A. Let E(x) be the exact
 * cumulative price of x period tokens. Prices are non-increasing, so E is
 * concave, and for before ≤ before' the marginal price of the same tokens is
 * no higher: E(b'+t) − E(b') ≤ E(b+t) − E(b). ceilTotal lies within 1 µcr of
 * E, so each direction gains at most one µcr of rounding. Hence A ≤ R, provided
 * the actual tokens are at most the bounds and the settle-time totals are at
 * least the reserve-time totals (totals only grow).
 */
export function reservationBound(
  tiers: ReservationTiers,
  totals: PeriodBefore,
  promptBound: number,
  maxOutput: number,
  markupBps: number,
): bigint {
  const lines = rateEvent(
    {
      tiers: tiers.input,
      before: totals.inputBefore,
      tokens: BigInt(promptBound),
    },
    {
      tiers: tiers.output,
      before: totals.outputBefore,
      tokens: BigInt(maxOutput),
    },
    markupBps,
  );
  // +1 µcr per direction (telescoped rounding).
  return lines.totalUcr + 2n;
}
