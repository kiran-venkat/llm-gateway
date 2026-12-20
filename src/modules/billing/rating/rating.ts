/**
 * Pure rating maths (billing slice 4). No Nest, no I/O, BigInt only.
 *
 * Units. A tier price is µcr per 1k tokens, so tokens × price is in
 * µcr/1000 ("milli-µcr") and is always an exact integer. Rounding to whole
 * µcr happens only on cumulative amounts, never per event.
 *
 * Graduated tiers (D9), measured on period-to-date tokens per (tenant,
 * provider, model, direction). exactCum(T) is the exact price of the first T
 * tokens of the period.
 *
 * Telescoped charges (plan §5 slice 4, §8): every per-event line is
 * L(after) − L(before) for a cumulative line L that depends only on the
 * period total T. So the per-event lines of any set of events, applied in
 * any order, sum to L(Σ tokens) exactly: no per-event rounding drift.
 *
 *   ceilTotal(T) = ceil(exactCum(T) × (10000 + markup_bps) / (1000 × 10000))
 *   base(T)      = floor(ceilTotal(T) × 10000 / (10000 + markup_bps))
 *   markup(T)    = ceilTotal(T) − base(T)
 *
 * Why base is derived from the rounded total, not ceil(exactCum(T) / 1000):
 * with independently rounded ceilBase and ceilTotal, ceilTotal − ceilBase is
 * NOT monotone in T, so one event's markup line can be −1 µcr (example: 0.5
 * µcr/token, 2000 bps, period total 2 → 3 tokens: base ceil(1.5) − ceil(1.0)
 * = 1, total ceil(1.8) − ceil(1.2) = 0). No telescoped split can keep both
 * Σ base = ceilBase(S) and markup ≥ 0 per event (that event alone forces
 * both). We keep the money exact (Σ total = ceilTotal(S)) and markup ≥ 0:
 *
 *   - base(T) = floor(C × 10000 / k) with C = ceilTotal(T), k = 10000 + m, is
 *     non-decreasing in C, and C is non-decreasing in T. So base lines ≥ 0.
 *   - markup(T) = C − floor(C × 10000 / k) = ceil(C × m / k), also
 *     non-decreasing in C. So markup lines ≥ 0. No clamp is needed.
 *   - base(T) stays within 1 µcr of ceilBase(T): ceilBase(T) − 1 ≤ base(T)
 *     ≤ ceilBase(T). With markup 0 it equals ceilBase(T) exactly.
 */

export const DIRECTIONS = ['input', 'output'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const BPS_DENOMINATOR = 10_000n;
export const MAX_MARKUP_BPS = 100_000;
/** Prices are per 1,000 tokens. */
const TOKENS_PER_PRICE_UNIT = 1_000n;

export interface Tier {
  /** First period-to-date token (0-based) priced at this tier. */
  startTokens: bigint;
  /** µcr per 1,000 tokens. */
  ucrPer1k: bigint;
}

export class RatingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RatingError';
  }
}

/** ceil(a / b) for a >= 0, b > 0. */
export function ceilDiv(a: bigint, b: bigint): bigint {
  if (a < 0n || b <= 0n) throw new RatingError('ceilDiv needs a >= 0, b > 0');
  return (a + b - 1n) / b;
}

/**
 * Why a tier list is invalid, or null if it is valid: non-empty, first tier
 * starts at 0, starts strictly increase, prices are ≥ 0 and never increase
 * (D9: the current tier price is then a safe upper bound).
 */
export function tierListError(tiers: readonly Tier[]): string | null {
  if (tiers.length === 0) return 'at least one tier is required';
  if (tiers[0].startTokens !== 0n) {
    return `the first tier must start at 0 tokens, not ${tiers[0].startTokens}`;
  }
  for (let i = 0; i < tiers.length; i += 1) {
    const tier = tiers[i];
    if (tier.ucrPer1k < 0n) {
      return `tier ${i} has a negative price (${tier.ucrPer1k})`;
    }
    if (i === 0) continue;
    const prev = tiers[i - 1];
    if (tier.startTokens <= prev.startTokens) {
      return `tier starts must strictly increase (tier ${i} starts at ${tier.startTokens}, after ${prev.startTokens})`;
    }
    if (tier.ucrPer1k > prev.ucrPer1k) {
      return `tier prices must not increase (tier ${i} costs ${tier.ucrPer1k} µcr/1k, more than ${prev.ucrPer1k})`;
    }
  }
  return null;
}

export function assertValidTiers(tiers: readonly Tier[]): void {
  const error = tierListError(tiers);
  if (error !== null) throw new RatingError(error);
}

export function assertValidMarkup(markupBps: number): void {
  if (
    !Number.isInteger(markupBps) ||
    markupBps < 0 ||
    markupBps > MAX_MARKUP_BPS
  ) {
    throw new RatingError(
      `markup_bps must be an integer from 0 to ${MAX_MARKUP_BPS}, got ${markupBps}`,
    );
  }
}

/** Exact price of the first `tokens` period tokens, in µcr/1000. */
export function exactCum(tiers: readonly Tier[], tokens: bigint): bigint {
  if (tokens < 0n) throw new RatingError('tokens must be >= 0');
  let sum = 0n;
  for (let i = 0; i < tiers.length; i += 1) {
    const start = tiers[i].startTokens;
    if (tokens <= start) break;
    const end = i + 1 < tiers.length ? tiers[i + 1].startTokens : tokens;
    const inTier = (tokens < end ? tokens : end) - start;
    sum += inTier * tiers[i].ucrPer1k;
  }
  return sum;
}

/** Exact cumulative price rounded up to whole µcr, no markup. */
export function ceilBase(tiers: readonly Tier[], tokens: bigint): bigint {
  return ceilDiv(exactCum(tiers, tokens), TOKENS_PER_PRICE_UNIT);
}

/** Exact cumulative price with markup, rounded up to whole µcr. */
export function ceilTotal(
  tiers: readonly Tier[],
  tokens: bigint,
  markupBps: number,
): bigint {
  return ceilDiv(
    exactCum(tiers, tokens) * (BPS_DENOMINATOR + BigInt(markupBps)),
    TOKENS_PER_PRICE_UNIT * BPS_DENOMINATOR,
  );
}

/** The base (pre-markup) part of a rounded cumulative total. */
export function baseOfTotal(total: bigint, markupBps: number): bigint {
  return (total * BPS_DENOMINATOR) / (BPS_DENOMINATOR + BigInt(markupBps));
}

export interface Lines {
  base: bigint;
  markup: bigint;
  total: bigint;
}

/** Cumulative lines for a period total of `tokens`. */
export function cumulativeLines(
  tiers: readonly Tier[],
  tokens: bigint,
  markupBps: number,
): Lines {
  const total = ceilTotal(tiers, tokens, markupBps);
  const base = baseOfTotal(total, markupBps);
  return { base, markup: total - base, total };
}

export interface DirectionUsage {
  tiers: readonly Tier[];
  /** Billable period-to-date tokens before this event. */
  before: bigint;
  /** This event's tokens in this direction. */
  tokens: bigint;
}

/** One direction's telescoped lines for one event. */
export function rateDirection(usage: DirectionUsage, markupBps: number): Lines {
  assertValidTiers(usage.tiers);
  assertValidMarkup(markupBps);
  if (usage.before < 0n || usage.tokens < 0n) {
    throw new RatingError('period totals and tokens must be >= 0');
  }
  const before = cumulativeLines(usage.tiers, usage.before, markupBps);
  const after = cumulativeLines(
    usage.tiers,
    usage.before + usage.tokens,
    markupBps,
  );
  return {
    base: after.base - before.base,
    markup: after.markup - before.markup,
    total: after.total - before.total,
  };
}

export interface EventCharge {
  inputUcr: bigint;
  outputUcr: bigint;
  markupUcr: bigint;
  totalUcr: bigint;
}

/** Rate one event: both directions, summed. total = input + output + markup. */
export function rateEvent(
  input: DirectionUsage,
  output: DirectionUsage,
  markupBps: number,
): EventCharge {
  const inLines = rateDirection(input, markupBps);
  const outLines = rateDirection(output, markupBps);
  return {
    inputUcr: inLines.base,
    outputUcr: outLines.base,
    markupUcr: inLines.markup + outLines.markup,
    totalUcr: inLines.total + outLines.total,
  };
}

const TOKENS_PER_CREDIT_DECIMALS = 6n;

/**
 * "1 credit = N tokens" for one tier price (D2): N = 1e9 / ucr_per_1k, with
 * the markup applied when given. A decimal string for display, truncated to
 * 6 decimals with trailing zeros removed. null for a free tier.
 */
export function tokensPerCredit(
  ucrPer1k: bigint,
  markupBps = 0,
): string | null {
  if (ucrPer1k < 0n) throw new RatingError('price must be >= 0');
  if (ucrPer1k === 0n) return null;
  assertValidMarkup(markupBps);
  // N = 1e9 × 10000 / (ucr × (10000 + m)), scaled by 10^6 for the decimals.
  const scale = 10n ** TOKENS_PER_CREDIT_DECIMALS;
  const scaled =
    (1_000_000_000n * BPS_DENOMINATOR * scale) /
    (ucrPer1k * (BPS_DENOMINATOR + BigInt(markupBps)));
  const whole = scaled / scale;
  const fraction = (scaled % scale)
    .toString()
    .padStart(Number(TOKENS_PER_CREDIT_DECIMALS), '0')
    .replace(/0+$/, '');
  return fraction.length > 0 ? `${whole}.${fraction}` : `${whole}`;
}
