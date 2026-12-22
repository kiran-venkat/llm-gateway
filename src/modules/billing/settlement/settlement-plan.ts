/**
 * Which journal a settle produces (plan §8, 6a). Pure: the settle service
 * reads the locked balances and passes them in, so every branch is unit
 * tested without a database.
 */

export type SettlementPlan =
  /** Nothing to post: no held reservation and nothing billable. */
  | { kind: 'none' }
  /** Release the held reservation in full. */
  | { kind: 'release'; reservedUcr: bigint }
  /** Held and A ≤ R: Dr reserved R · Cr revenue A · Cr available R − A. */
  | { kind: 'settle'; chargedUcr: bigint; reservedUcr: bigint }
  /** Held and A > R: overrun from headroom, then write off the rest. */
  | {
      kind: 'overrun';
      chargedUcr: bigint;
      reservedUcr: bigint;
      fromAvailableUcr: bigint;
      writtenOffUcr: bigint;
    }
  /** No held reservation (none, or expired): charge straight from available. */
  | {
      kind: 'direct';
      chargedUcr: bigint;
      fromAvailableUcr: bigint;
      writtenOffUcr: bigint;
    };

export interface SettlementInput {
  billable: boolean;
  /** The rated amount A; 0 when not billable. */
  chargedUcr: bigint;
  /** Set only for a reservation still `held` under the lock. */
  held: { reservedUcr: bigint } | null;
  /** customer_available − min_balance under the lock (may be ≤ 0). */
  headroomUcr: bigint;
}

function nonNegative(value: bigint): bigint {
  return value < 0n ? 0n : value;
}

export function planSettlement(input: SettlementInput): SettlementPlan {
  const { billable, chargedUcr, held, headroomUcr } = input;
  if (held !== null) {
    if (!billable || chargedUcr === 0n) {
      return { kind: 'release', reservedUcr: held.reservedUcr };
    }
    if (chargedUcr <= held.reservedUcr) {
      return {
        kind: 'settle',
        chargedUcr,
        reservedUcr: held.reservedUcr,
      };
    }
    const over = chargedUcr - held.reservedUcr;
    const fromAvailableUcr =
      over < nonNegative(headroomUcr) ? over : nonNegative(headroomUcr);
    return {
      kind: 'overrun',
      chargedUcr,
      reservedUcr: held.reservedUcr,
      fromAvailableUcr,
      writtenOffUcr: over - fromAvailableUcr,
    };
  }
  if (!billable || chargedUcr === 0n) return { kind: 'none' };
  const headroom = nonNegative(headroomUcr);
  const fromAvailableUcr = chargedUcr < headroom ? chargedUcr : headroom;
  return {
    kind: 'direct',
    chargedUcr,
    fromAvailableUcr,
    writtenOffUcr: chargedUcr - fromAvailableUcr,
  };
}
