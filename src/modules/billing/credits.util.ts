/**
 * Credits and decimal strings (D1). Money is BIGINT micro-credits (µcr,
 * 1 credit = 1,000,000 µcr); APIs show credits as decimal strings. Nothing
 * here uses floats: decimals are parsed into (integer, scale) pairs.
 */

export const UCR_PER_CREDIT = 1_000_000n;
const CREDIT_DECIMALS = 6;

/** A non-negative decimal: value = digits / 10^scale. */
export interface ParsedDecimal {
  digits: bigint;
  scale: number;
}

const DECIMAL_PATTERN = /^(\d+)(?:\.(\d+))?$/;

/** Parse "0.0005" exactly. Rejects signs, exponents and empty strings. */
export function parseDecimal(value: string): ParsedDecimal {
  const match = DECIMAL_PATTERN.exec(value.trim());
  if (!match) {
    throw new Error(`not a plain non-negative decimal: '${value}'`);
  }
  const fraction = match[2] ?? '';
  return { digits: BigInt(match[1] + fraction), scale: fraction.length };
}

/** a / b rounded half up, for a >= 0 and b > 0. */
export function divRoundHalfUp(a: bigint, b: bigint): bigint {
  if (a < 0n || b <= 0n) {
    throw new Error('divRoundHalfUp needs a >= 0 and b > 0');
  }
  return (2n * a + b) / (2n * b);
}

/**
 * µcr per 1k tokens for a USD price per 1k tokens (D2):
 * round(usdPer1k / usdPerCredit × 1e6), half up, from decimal strings.
 */
export function ucrPer1kFromUsd(
  usdPer1k: string,
  usdPerCredit: string,
): bigint {
  const usd = parseDecimal(usdPer1k);
  const perCredit = parseDecimal(usdPerCredit);
  if (perCredit.digits === 0n) {
    throw new Error('USD_PER_CREDIT must be greater than 0');
  }
  // (u / 10^su) / (c / 10^sc) × 1e6 = u × 10^sc × 1e6 / (c × 10^su)
  return divRoundHalfUp(
    usd.digits * 10n ** BigInt(perCredit.scale) * UCR_PER_CREDIT,
    perCredit.digits * 10n ** BigInt(usd.scale),
  );
}

/**
 * Format `numerator / 10^scale` as a decimal string with exactly `scale`
 * fraction digits (none if scale is 0).
 */
export function formatScaled(numerator: bigint, scale: number): string {
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const sign = negative ? '-' : '';
  if (scale === 0) return `${sign}${abs}`;
  const unit = 10n ** BigInt(scale);
  const whole = abs / unit;
  const fraction = (abs % unit).toString().padStart(scale, '0');
  return `${sign}${whole}.${fraction}`;
}

/** 12345678n µcr → "12.345678" credits. */
export function formatCredits(ucr: bigint): string {
  return formatScaled(ucr, CREDIT_DECIMALS);
}

/** "12.300000" → "12.3", "2000.000000" → "2000". */
export function trimDecimal(value: string): string {
  if (!value.includes('.')) return value;
  return value.replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * Credits as a plain decimal string with at most 6 fraction digits → exact
 * µcr. "100" → 100000000n, "0.000001" → 1n. Rejects signs, exponents and a
 * 7th decimal (it would not be a whole µcr).
 */
export function parseCredits(value: string): bigint {
  const { digits, scale } = parseDecimal(value);
  if (scale > CREDIT_DECIMALS) {
    throw new Error(
      `credits have at most ${CREDIT_DECIMALS} decimal places: '${value}'`,
    );
  }
  return digits * 10n ** BigInt(CREDIT_DECIMALS - scale);
}
