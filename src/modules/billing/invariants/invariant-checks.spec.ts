import {
  INVARIANT_CHECK_CODES,
  RawReservationLedger,
  judgeReservationLedger,
  mapBalanceDrift,
  mapBelowMinBalance,
  mapChargeSettleMismatch,
  mapOverdueReservation,
  mapRevenueMismatch,
  mapTrialBalance,
  mapUnbalancedEntry,
  snapshotHash,
} from './invariant-checks';

const T = '00000000-0000-4000-8000-000000000001';

describe('invariant check codes', () => {
  it('are stable strings (slice 9 stores them)', () => {
    expect(INVARIANT_CHECK_CODES).toEqual({
      I1: 'I1_unbalanced_entry',
      I2: 'I2_balance_drift',
      I3: 'I3_below_min_balance',
      I4: 'I4_charge_settle_mismatch',
      I5: 'I5_reservation_overdue',
      I6: 'I6_revenue_mismatch',
      TRIAL_BALANCE: 'trial_balance_mismatch',
      RESERVATION_LEDGER: 'reservation_ledger_mismatch',
    });
  });
});

describe('row mapping', () => {
  it('I1: count becomes a number, sum stays bigint', () => {
    expect(
      mapUnbalancedEntry({ entry_id: 'e', tenant_id: T, n: 1n, total: 5n }),
    ).toEqual({ entryId: 'e', tenantId: T, postingCount: 1, sum: 5n });
  });

  it('I2', () => {
    expect(
      mapBalanceDrift({
        account_id: 'a',
        tenant_id: T,
        code: 'customer_available',
        balance: 10n,
        expected: 7n,
      }),
    ).toEqual({
      accountId: 'a',
      tenantId: T,
      code: 'customer_available',
      balance: 10n,
      expected: 7n,
    });
  });

  it('I3', () => {
    expect(
      mapBelowMinBalance({
        account_id: 'a',
        tenant_id: T,
        code: 'customer_reserved',
        balance: -1n,
        min_balance: 0n,
      }),
    ).toEqual({
      accountId: 'a',
      tenantId: T,
      code: 'customer_reserved',
      balance: -1n,
      minBalance: 0n,
    });
  });

  it('I4: keeps nulls, rejects an unknown problem', () => {
    expect(
      mapChargeSettleMismatch({
        usage_event_id: 'u',
        tenant_id: T,
        problem: 'missing_charge',
        total_ucr: null,
        revenue_credit: null,
      }),
    ).toEqual({
      usageEventId: 'u',
      tenantId: T,
      problem: 'missing_charge',
      totalUcr: null,
      revenueCreditUcr: null,
    });
    expect(() =>
      mapChargeSettleMismatch({
        usage_event_id: 'u',
        tenant_id: T,
        problem: 'nope',
        total_ucr: null,
        revenue_credit: null,
      }),
    ).toThrow(/unknown I4 problem/);
  });

  it('I5, I6, trial balance', () => {
    const at = new Date('2026-12-21T00:00:00Z');
    expect(
      mapOverdueReservation({
        id: 'r',
        tenant_id: T,
        usage_event_id: 'u',
        expires_at: at,
      }),
    ).toEqual({
      reservationId: 'r',
      tenantId: T,
      usageEventId: 'u',
      expiresAt: at,
    });
    expect(
      mapRevenueMismatch({ tenant_id: T, revenue: 3n, charges: 2n }),
    ).toEqual({ tenantId: T, revenueUcr: 3n, billableChargesUcr: 2n });
    expect(mapTrialBalance({ tenant_id: T, debits: 9n, credits: 8n })).toEqual({
      tenantId: T,
      debitNormalUcr: 9n,
      creditNormalUcr: 8n,
    });
  });
});

describe('judgeReservationLedger', () => {
  function facts(over: Partial<RawReservationLedger>): RawReservationLedger {
    return {
      id: 'r',
      tenant_id: T,
      usage_event_id: 'u',
      status: 'settled',
      amount_ucr: 100n,
      written_off_ucr: 0n,
      reserve_entry_ok: true,
      reserve_reserved_amt: -100n,
      settle_n: 1n,
      release_n: 0n,
      expire_n: 0n,
      settle_reserved_amt: 100n,
      settle_write_off_amt: null,
      release_reserved_amt: null,
      expire_reserved_amt: null,
      ...over,
    };
  }
  const problems = (over: Partial<RawReservationLedger>) =>
    judgeReservationLedger(facts(over))?.problems ?? [];

  it('a clean settle, overrun, release, expiry and held pass', () => {
    expect(problems({})).toEqual([]);
    expect(problems({ written_off_ucr: 7n, settle_write_off_amt: 7n })).toEqual(
      [],
    );
    expect(
      problems({
        status: 'released',
        settle_n: 0n,
        settle_reserved_amt: null,
        release_n: 1n,
        release_reserved_amt: 100n,
      }),
    ).toEqual([]);
    expect(
      problems({
        status: 'expired',
        settle_n: 0n,
        settle_reserved_amt: null,
        expire_n: 1n,
        expire_reserved_amt: 100n,
      }),
    ).toEqual([]);
    expect(
      problems({ status: 'held', settle_n: 0n, settle_reserved_amt: null }),
    ).toEqual([]);
  });

  it('an expired reservation may have a late direct settle that leaves reserved alone', () => {
    const late = {
      status: 'expired',
      settle_n: 1n,
      settle_reserved_amt: null,
      expire_n: 1n,
      expire_reserved_amt: 100n,
    };
    expect(problems(late)).toEqual([]);
    expect(problems({ ...late, settle_reserved_amt: 100n })).toEqual([
      'expired_direct_settle_touched_reserved',
    ]);
  });

  it('flags a wrong or missing reserve entry', () => {
    expect(problems({ reserve_entry_ok: false })).toEqual([
      'reserve_entry_mismatch',
    ]);
    expect(problems({ reserve_reserved_amt: -99n })).toEqual([
      'reserve_amount_mismatch',
    ]);
    expect(problems({ reserve_reserved_amt: null })).toEqual([
      'reserve_amount_mismatch',
    ]);
  });

  it('flags resolution entries that do not match the status', () => {
    expect(problems({ status: 'held' })).toEqual([
      'held_but_resolved_in_ledger',
    ]);
    expect(problems({ settle_n: 0n })).toEqual(['settled_entry_count']);
    expect(problems({ expire_n: 1n })).toEqual(['settled_entry_count']);
    expect(problems({ settle_reserved_amt: 90n })).toEqual([
      'settled_amount_mismatch',
    ]);
    expect(problems({ written_off_ucr: 5n })).toEqual(['written_off_mismatch']);
    expect(problems({ status: 'released' })).toEqual(['released_entry_count']);
    expect(
      problems({
        status: 'released',
        settle_n: 0n,
        release_n: 1n,
        release_reserved_amt: 1n,
      }),
    ).toEqual(['released_amount_mismatch']);
    expect(problems({ status: 'expired', settle_n: 0n })).toEqual([
      'expired_entry_count',
    ]);
    expect(
      problems({
        status: 'expired',
        settle_n: 0n,
        expire_n: 1n,
        release_n: 1n,
      }),
    ).toEqual(['expired_entry_count']);
    expect(
      problems({
        status: 'expired',
        settle_n: 0n,
        expire_n: 1n,
        expire_reserved_amt: 5n,
      }),
    ).toEqual(['expired_amount_mismatch']);
  });

  it('reports the reservation it judged', () => {
    expect(judgeReservationLedger(facts({ settle_n: 2n }))).toEqual({
      reservationId: 'r',
      tenantId: T,
      usageEventId: 'u',
      status: 'settled',
      problems: ['settled_entry_count'],
    });
  });
});

describe('snapshotHash', () => {
  const rows = [
    { id: 'a', balance: 1n },
    { id: 'b', balance: -2n },
  ];

  it('is deterministic and reports the counts', () => {
    const s = snapshotHash(rows, 3, 4);
    expect(s).toEqual({
      hash: snapshotHash(rows, 3, 4).hash,
      accounts: 2,
      entries: 3,
      charges: 4,
    });
    expect(s.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes with any balance, count or order', () => {
    const base = snapshotHash(rows, 3, 4).hash;
    expect(
      snapshotHash([rows[0], { id: 'b', balance: -1n }], 3, 4).hash,
    ).not.toBe(base);
    expect(snapshotHash(rows, 4, 4).hash).not.toBe(base);
    expect(snapshotHash(rows, 3, 5).hash).not.toBe(base);
    expect(snapshotHash([rows[1], rows[0]], 3, 4).hash).not.toBe(base);
  });
});
