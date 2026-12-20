import { planSettlement } from './settlement-plan';

describe('planSettlement', () => {
  const HEALTHY = 10_000_000n;

  it('held, not billable → release the full reservation', () => {
    expect(
      planSettlement({
        billable: false,
        chargedUcr: 0n,
        held: { reservedUcr: 500n },
        headroomUcr: HEALTHY,
      }),
    ).toEqual({ kind: 'release', reservedUcr: 500n });
  });

  it('held, billable but A = 0 → release', () => {
    expect(
      planSettlement({
        billable: true,
        chargedUcr: 0n,
        held: { reservedUcr: 500n },
        headroomUcr: HEALTHY,
      }),
    ).toEqual({ kind: 'release', reservedUcr: 500n });
  });

  it('held, A < R → settle with the reserved amount', () => {
    expect(
      planSettlement({
        billable: true,
        chargedUcr: 300n,
        held: { reservedUcr: 500n },
        headroomUcr: HEALTHY,
      }),
    ).toEqual({ kind: 'settle', chargedUcr: 300n, reservedUcr: 500n });
  });

  it('held, A = R → settle (nothing returned)', () => {
    expect(
      planSettlement({
        billable: true,
        chargedUcr: 500n,
        held: { reservedUcr: 500n },
        headroomUcr: 0n,
      }),
    ).toEqual({ kind: 'settle', chargedUcr: 500n, reservedUcr: 500n });
  });

  it('held, A > R with ample headroom → overrun fully from available', () => {
    expect(
      planSettlement({
        billable: true,
        chargedUcr: 700n,
        held: { reservedUcr: 500n },
        headroomUcr: HEALTHY,
      }),
    ).toEqual({
      kind: 'overrun',
      chargedUcr: 700n,
      reservedUcr: 500n,
      fromAvailableUcr: 200n,
      writtenOffUcr: 0n,
    });
  });

  it('held, A > R with headroom below the overrun → the rest is written off', () => {
    expect(
      planSettlement({
        billable: true,
        chargedUcr: 700n,
        held: { reservedUcr: 500n },
        headroomUcr: 50n,
      }),
    ).toEqual({
      kind: 'overrun',
      chargedUcr: 700n,
      reservedUcr: 500n,
      fromAvailableUcr: 50n,
      writtenOffUcr: 150n,
    });
  });

  it('held, A > R with no headroom → all of the overrun is written off', () => {
    expect(
      planSettlement({
        billable: true,
        chargedUcr: 700n,
        held: { reservedUcr: 500n },
        headroomUcr: 0n,
      }),
    ).toEqual({
      kind: 'overrun',
      chargedUcr: 700n,
      reservedUcr: 500n,
      fromAvailableUcr: 0n,
      writtenOffUcr: 200n,
    });
  });

  it('held, A > R, negative headroom (postpaid floor breached) counts as zero headroom', () => {
    const plan = planSettlement({
      billable: true,
      chargedUcr: 700n,
      held: { reservedUcr: 500n },
      headroomUcr: -10n,
    });
    expect(plan).toMatchObject({
      kind: 'overrun',
      fromAvailableUcr: 0n,
      writtenOffUcr: 200n,
    });
  });

  it('no reservation, billable → direct settle from available, then write-off', () => {
    expect(
      planSettlement({
        billable: true,
        chargedUcr: 400n,
        held: null,
        headroomUcr: 1_000n,
      }),
    ).toEqual({
      kind: 'direct',
      chargedUcr: 400n,
      fromAvailableUcr: 400n,
      writtenOffUcr: 0n,
    });
    expect(
      planSettlement({
        billable: true,
        chargedUcr: 400n,
        held: null,
        headroomUcr: 150n,
      }),
    ).toEqual({
      kind: 'direct',
      chargedUcr: 400n,
      fromAvailableUcr: 150n,
      writtenOffUcr: 250n,
    });
    expect(
      planSettlement({
        billable: true,
        chargedUcr: 400n,
        held: null,
        headroomUcr: 0n,
      }),
    ).toEqual({
      kind: 'direct',
      chargedUcr: 400n,
      fromAvailableUcr: 0n,
      writtenOffUcr: 400n,
    });
  });

  it('no reservation, not billable → nothing to post', () => {
    expect(
      planSettlement({
        billable: false,
        chargedUcr: 0n,
        held: null,
        headroomUcr: HEALTHY,
      }),
    ).toEqual({ kind: 'none' });
  });

  it('no reservation, billable but A = 0 → nothing to post (caller records zero_amount)', () => {
    expect(
      planSettlement({
        billable: true,
        chargedUcr: 0n,
        held: null,
        headroomUcr: HEALTHY,
      }),
    ).toEqual({ kind: 'none' });
  });
});
