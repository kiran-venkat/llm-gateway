import { InvariantsRepository } from './invariants.repository';
import {
  DEFAULT_SWEEP_GRACE_SECONDS,
  InvariantsService,
} from './invariants.service';
import { INVARIANT_CHECK_CODES } from './invariant-checks';

const T = '00000000-0000-4000-8000-000000000001';

function repoStub(): jest.Mocked<InvariantsRepository> {
  return {
    unbalancedEntries: jest.fn().mockResolvedValue([]),
    balanceDrift: jest.fn().mockResolvedValue([]),
    belowMinBalance: jest.fn().mockResolvedValue([]),
    chargeSettleMismatches: jest.fn().mockResolvedValue([]),
    overdueReservations: jest.fn().mockResolvedValue([]),
    revenueMismatches: jest.fn().mockResolvedValue([]),
    trialBalanceMismatches: jest.fn().mockResolvedValue([]),
    reservationLedgerFacts: jest.fn().mockResolvedValue([]),
    snapshotFacts: jest
      .fn()
      .mockResolvedValue({ accounts: [], entries: 0, charges: 0 }),
  } as unknown as jest.Mocked<InvariantsRepository>;
}

describe('InvariantsService', () => {
  it('runAll on clean books: ok, every check present in a fixed order', async () => {
    const repo = repoStub();
    const report = await new InvariantsService(repo).runAll({ tenantId: T });
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => c.code)).toEqual(
      Object.values(INVARIANT_CHECK_CODES),
    );
    expect(repo.unbalancedEntries).toHaveBeenCalledWith({
      tenantId: T,
      db: undefined,
    });
    expect(repo.overdueReservations).toHaveBeenCalledWith(
      { tenantId: T, db: undefined },
      DEFAULT_SWEEP_GRACE_SECONDS,
    );
  });

  it('runAll reports a violation under its code and passes the I5 grace', async () => {
    const repo = repoStub();
    repo.revenueMismatches.mockResolvedValue([
      { tenant_id: T, revenue: 5n, charges: 4n },
    ]);
    const report = await new InvariantsService(repo).runAll({
      sweepGraceSeconds: 7,
    });
    expect(report.ok).toBe(false);
    const failing = report.checks.filter((c) => c.violations.length > 0);
    expect(failing).toEqual([
      {
        code: 'I6_revenue_mismatch',
        violations: [{ tenantId: T, revenueUcr: 5n, billableChargesUcr: 4n }],
      },
    ]);
    expect(repo.overdueReservations).toHaveBeenCalledWith(
      { tenantId: undefined, db: undefined },
      7,
    );
  });

  it('reservationLedgerMismatches keeps only judged problems', async () => {
    const repo = repoStub();
    const clean = {
      id: 'ok',
      tenant_id: T,
      usage_event_id: 'u1',
      status: 'held',
      amount_ucr: 10n,
      written_off_ucr: 0n,
      reserve_entry_ok: true,
      reserve_reserved_amt: -10n,
      settle_n: 0n,
      release_n: 0n,
      expire_n: 0n,
      settle_reserved_amt: null,
      settle_write_off_amt: null,
      release_reserved_amt: null,
      expire_reserved_amt: null,
    };
    repo.reservationLedgerFacts.mockResolvedValue([
      clean,
      { ...clean, id: 'bad', usage_event_id: 'u2', status: 'settled' },
    ]);
    const out = await new InvariantsService(repo).reservationLedgerMismatches();
    expect(out.map((m) => [m.reservationId, m.problems])).toEqual([
      ['bad', ['settled_entry_count']],
    ]);
  });

  it('snapshot hashes the repository facts', async () => {
    const repo = repoStub();
    repo.snapshotFacts.mockResolvedValue({
      accounts: [{ id: 'a', balance: 1n }],
      entries: 2,
      charges: 1,
    });
    const snap = await new InvariantsService(repo).snapshot({ tenantId: T });
    expect(snap).toMatchObject({ accounts: 1, entries: 2, charges: 1 });
    expect(repo.snapshotFacts).toHaveBeenCalledWith({ tenantId: T });
  });
});
