import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { resetDb } from './helpers/db';
import { bootApp, TestApp } from './helpers/app';
import { flushRedis } from './helpers/redis';
import { seedMockTenant, SeededMockTenant } from './helpers/seed';
import { seedMockPricesAndDefaultCard } from './helpers/rate-card';
import { accountIds, rawEntry, rawInsertPosting } from './helpers/ledger';
import { failingChecks, invariantsOf } from './helpers/invariants';
import { DbClient } from '../../src/modules/billing/db-client';
import { ReservationService } from '../../src/modules/billing/reservations/reservation.service';
import { UsageRecorder } from '../../src/modules/billing/metering/usage-recorder.service';
import { UsageEventsRepository } from '../../src/modules/billing/metering/usage-events.repository';
import { buildUsageEvent } from '../../src/modules/billing/metering/usage-event.mapping';
import { usageEventPayloadHash } from '../../src/modules/billing/metering/usage-event-hash.util';
import { UsageOutcome } from '../../src/modules/billing/metering/usage-event.types';
import { ReservationSweeper } from '../../src/modules/billing/reservations/reservation-sweeper';
import { WalletService } from '../../src/modules/billing/wallet/wallet.service';

const MODEL = 'mock-small';

/** Thrown to roll a provoking transaction back after the check has run. */
class Rollback extends Error {}

/**
 * Plan 6b §A: each production invariant check is shown to find a violation
 * it was built for. Where the database already makes the violation
 * impossible (I1, I2, I3), the test first proves the DB blocks it, then
 * provokes it inside a transaction with the guard switched off (DDL is
 * transactional in Postgres) and rolls back: the check is defence in depth.
 */
describe('Billing invariant checks (slice 6b)', () => {
  let t: TestApp;
  let tenant: SeededMockTenant;
  let versionId: string;

  beforeAll(async () => {
    t = await bootApp({ reservationTtlSeconds: 1 });
  });

  afterAll(async () => {
    await t.drainQueues();
    await t.close();
  });

  beforeEach(async () => {
    await t.drainQueues();
    await resetDb(t.prisma);
    await flushRedis(t.redis);
    tenant = await seedMockTenant(t.prisma, 'inv-tenant', { credits: '100' });
    const card = await seedMockPricesAndDefaultCard(t.prisma);
    if (!card.versionId) throw new Error('default card has no version');
    versionId = card.versionId;
  });

  /** Run `fn` in a transaction that is always rolled back; return its value. */
  async function provoke<R>(fn: (tx: DbClient) => Promise<R>): Promise<R> {
    let out: R | undefined;
    await t.prisma
      .$transaction(async (tx) => {
        out = await fn(tx);
        throw new Rollback();
      })
      .catch((err: unknown) => {
        if (!(err instanceof Rollback)) throw err;
      });
    return out as R;
  }

  function eventFor(id: string, outcome: UsageOutcome = 'success') {
    return buildUsageEvent({
      id,
      tenantId: tenant.tenantId,
      apiKeyId: tenant.apiKeyId,
      clientRequestId: null,
      provider: 'mock',
      model: MODEL,
      requestedModel: MODEL,
      stream: false,
      cacheHit: false,
      outcome,
      promptTokens: outcome === 'success' ? 5 : 0,
      completionTokens: outcome === 'success' ? 4 : 0,
      usageSource: outcome === 'success' ? 'provider' : 'none',
      occurredAt: new Date(),
      providerCostUsdMicros: 0,
    });
  }

  async function reserve(eventId = randomUUID()) {
    const r = await t.app.get(ReservationService).reserve({
      tenantId: tenant.tenantId,
      apiKeyId: tenant.apiKeyId,
      usageEventId: eventId,
      provider: 'mock',
      model: MODEL,
      messages: [{ content: 'invariants' }],
      maxTokens: 5,
      at: new Date(),
    });
    return { eventId, ...r };
  }

  /** A real reserve → settle through the production services. */
  async function settledCall(outcome: UsageOutcome = 'success') {
    const r = await reserve();
    expect(
      await t.app.get(UsageRecorder).record(eventFor(r.eventId, outcome)),
    ).toBe('inserted');
    return r;
  }

  /** A usage event row with no charge (the repository, not record()). */
  async function insertBareEvent(): Promise<string> {
    const event = eventFor(randomUUID());
    const stored = await t.app
      .get(UsageEventsRepository)
      .insertIfAbsent(event, usageEventPayloadHash(event));
    expect(stored).not.toBeNull();
    return event.id;
  }

  async function insertCharge(
    eventId: string,
    opts: {
      billable: boolean;
      totalUcr: bigint;
      journalEntryId: string | null;
    },
  ): Promise<void> {
    await t.prisma.$executeRaw(Prisma.sql`
      INSERT INTO usage_charges (
        usage_event_id, tenant_id, rate_card_version_id, period_start,
        input_ucr, output_ucr, markup_ucr, total_ucr, billable,
        non_billable_reason, journal_entry_id
      ) VALUES (
        ${eventId}::uuid, ${tenant.tenantId}::uuid,
        ${opts.billable ? versionId : null}::uuid,
        date_trunc('month', now()),
        ${opts.totalUcr}::bigint, 0, 0, ${opts.totalUcr}::bigint,
        ${opts.billable}, ${opts.billable ? null : 'zero_tokens'},
        ${opts.journalEntryId}::uuid
      )
    `);
  }

  async function entryIdByKey(key: string): Promise<string> {
    const e = await t.prisma.journalEntry.findUniqueOrThrow({
      where: { idempotencyKey: key },
    });
    return e.id;
  }

  it('real traffic (settle, release, overrun-free) passes every check', async () => {
    await settledCall('success');
    await settledCall('provider_error_before_output');
    await reserve(); // still held, not overdue for the 60 s default grace
    expect(await failingChecks(t)).toEqual([]);
    expect(await failingChecks(t, { tenantId: tenant.tenantId })).toEqual([]);
  });

  // ── I1 ─────────────────────────────────────────────────────────────────

  it('I1: the DB rejects an unbalanced entry at COMMIT; inside the transaction the check finds it', async () => {
    const ids = await accountIds(t.prisma, tenant.tenantId);
    await expect(
      rawEntry(t.prisma, tenant.tenantId, [[ids.grants, 5n]]),
    ).rejects.toThrow();

    const found = await provoke(async (tx) => {
      const entry = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        INSERT INTO journal_entries (tenant_id, kind, idempotency_key, request_hash)
        VALUES (${tenant.tenantId}::uuid, 'adjustment', ${`raw:${randomUUID()}`}, ${'0'.repeat(64)})
        RETURNING id::text AS id`);
      await rawInsertPosting(tx, entry[0].id, ids.grants, 5n);
      return invariantsOf(t).unbalancedEntries({ db: tx });
    });
    expect(found).toEqual([
      expect.objectContaining({
        tenantId: tenant.tenantId,
        postingCount: 1,
        sum: 5n,
      }),
    ]);
    expect(await invariantsOf(t).unbalancedEntries()).toEqual([]);
  });

  // ── I2 + trial balance ────────────────────────────────────────────────

  it('I2 and the trial balance: a direct balance UPDATE is blocked; with the guard off both checks find it', async () => {
    const ids = await accountIds(t.prisma, tenant.tenantId);
    await expect(
      t.prisma
        .$executeRaw`UPDATE ledger_accounts SET balance = balance + 1 WHERE id = ${ids.grants}::uuid`,
    ).rejects.toThrow(/balance changes only through ledger_postings/);

    const [drift, trial] = await provoke(async (tx) => {
      await tx.$executeRawUnsafe(
        'ALTER TABLE ledger_accounts DISABLE TRIGGER ledger_accounts_guard',
      );
      await tx.$executeRaw`UPDATE ledger_accounts SET balance = balance + 1 WHERE id = ${ids.grants}::uuid`;
      return Promise.all([
        invariantsOf(t).balanceDrift({ db: tx, tenantId: tenant.tenantId }),
        invariantsOf(t).trialBalanceMismatches({ db: tx }),
      ]);
    });
    expect(drift).toEqual([
      expect.objectContaining({
        accountId: ids.grants,
        code: 'grants',
        balance: drift[0].expected + 1n,
      }),
    ]);
    expect(trial).toEqual([
      {
        tenantId: tenant.tenantId,
        debitNormalUcr: trial[0].creditNormalUcr + 1n,
        creditNormalUcr: trial[0].creditNormalUcr,
      },
    ]);
    expect(await failingChecks(t)).toEqual([]);
  });

  // ── I3 ─────────────────────────────────────────────────────────────────

  it('I3: overspend is blocked by the trigger and the CHECK; with them off the check finds available < min and reserved < 0', async () => {
    const ids = await accountIds(t.prisma, tenant.tenantId);
    // Spending more than the wallet holds through the ledger: blocked.
    await expect(
      rawEntry(t.prisma, tenant.tenantId, [
        [ids.customer_available, 200_000_000n],
        [ids.grants, -200_000_000n],
      ]),
    ).rejects.toThrow(/insufficient balance/);
    // Raising the floor above the balance: blocked by the CHECK.
    await expect(
      t.prisma
        .$executeRaw`UPDATE ledger_accounts SET min_balance = balance + 1 WHERE id = ${ids.customer_available}::uuid`,
    ).rejects.toThrow(/ledger_accounts_min_balance_check/);

    const found = await provoke(async (tx) => {
      await tx.$executeRawUnsafe(
        'ALTER TABLE ledger_accounts DROP CONSTRAINT ledger_accounts_min_balance_check',
      );
      await tx.$executeRawUnsafe(
        'ALTER TABLE ledger_accounts DISABLE TRIGGER ledger_accounts_guard',
      );
      await tx.$executeRaw`UPDATE ledger_accounts SET min_balance = balance + 1 WHERE id = ${ids.customer_available}::uuid`;
      await tx.$executeRaw`UPDATE ledger_accounts SET balance = -1 WHERE id = ${ids.customer_reserved}::uuid`;
      return invariantsOf(t).belowMinBalance({
        db: tx,
        tenantId: tenant.tenantId,
      });
    });
    expect(found.map((r) => r.code).sort()).toEqual([
      'customer_available',
      'customer_reserved',
    ]);
    expect(found.find((r) => r.code === 'customer_reserved')).toMatchObject({
      balance: -1n,
      minBalance: 0n,
    });
    expect(await invariantsOf(t).belowMinBalance()).toEqual([]);
  });

  // ── I4 ─────────────────────────────────────────────────────────────────

  it('I4: an event with no charge is found', async () => {
    const eventId = await insertBareEvent();
    expect(await invariantsOf(t).chargeSettleMismatches()).toEqual([
      {
        usageEventId: eventId,
        tenantId: tenant.tenantId,
        problem: 'missing_charge',
        totalUcr: null,
        revenueCreditUcr: null,
      },
    ]);
  });

  it('I4: a billable charge linked to a non-settle journal, or to a settle whose revenue ≠ total, is found', async () => {
    const real = await settledCall('success');
    const settleId = await entryIdByKey(`settle:${real.eventId}`);
    const grantEntry = await t.prisma.journalEntry.findFirstOrThrow({
      where: { tenantId: tenant.tenantId, kind: 'grant' },
    });

    const wrongKind = await insertBareEvent();
    await insertCharge(wrongKind, {
      billable: true,
      totalUcr: 10n,
      journalEntryId: grantEntry.id,
    });
    const wrongAmount = await insertBareEvent();
    await insertCharge(wrongAmount, {
      billable: true,
      totalUcr: 1n,
      journalEntryId: settleId,
    });

    const found = await invariantsOf(t).chargeSettleMismatches();
    expect(found.map((f) => [f.usageEventId, f.problem]).sort()).toEqual(
      [
        [wrongKind, 'journal_not_settle'],
        [wrongAmount, 'revenue_credit_mismatch'],
      ].sort(),
    );
    expect(found.find((f) => f.usageEventId === wrongAmount)).toMatchObject({
      totalUcr: 1n,
    });
  });

  it('I4: a billable charge with no journal is blocked by the CHECK; a non-billable charge with a journal is found', async () => {
    const noJournal = await insertBareEvent();
    await expect(
      insertCharge(noJournal, {
        billable: true,
        totalUcr: 10n,
        journalEntryId: null,
      }),
    ).rejects.toThrow(/usage_charges_settle_journal_check/);

    const grantEntry = await t.prisma.journalEntry.findFirstOrThrow({
      where: { tenantId: tenant.tenantId, kind: 'grant' },
    });
    const nonBillable = await insertBareEvent();
    await insertCharge(nonBillable, {
      billable: false,
      totalUcr: 0n,
      journalEntryId: grantEntry.id,
    });
    expect(
      (await invariantsOf(t).chargeSettleMismatches()).map((f) => [
        f.usageEventId,
        f.problem,
      ]),
    ).toEqual(
      [
        [noJournal, 'missing_charge'],
        [nonBillable, 'non_billable_settled'],
      ].sort((a, b) => a[0].localeCompare(b[0])),
    );
  });

  // ── I5 ─────────────────────────────────────────────────────────────────

  it('I5: a held reservation past expires_at + grace is found; within the grace it is not', async () => {
    const r = await reserve(); // TTL 1 s in this app
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(await invariantsOf(t).overdueReservations({}, 0)).toEqual([
      expect.objectContaining({
        reservationId: r.reservationId,
        usageEventId: r.eventId,
        tenantId: tenant.tenantId,
      }),
    ]);
    expect(await invariantsOf(t).overdueReservations({}, 60)).toEqual([]);
  });

  // ── I6 ─────────────────────────────────────────────────────────────────

  it('I6: revenue posted without a charge is found', async () => {
    await settledCall('success');
    expect(await invariantsOf(t).revenueMismatches()).toEqual([]);
    const ids = await accountIds(t.prisma, tenant.tenantId);
    await rawEntry(t.prisma, tenant.tenantId, [
      [ids.grants, 7n],
      [ids.revenue_usage, -7n],
    ]);
    const [row] = await invariantsOf(t).revenueMismatches();
    expect(row.tenantId).toBe(tenant.tenantId);
    expect(row.revenueUcr - row.billableChargesUcr).toBe(7n);
  });

  // ── Reservations ↔ ledger ─────────────────────────────────────────────

  it('reservations ↔ ledger: a held reservation with a release entry, and a reservation whose reserve amount differs, are found', async () => {
    const held = await reserve();
    const ids = await accountIds(t.prisma, tenant.tenantId);
    await t.prisma.$transaction(async (tx) => {
      const [entry] = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        INSERT INTO journal_entries (tenant_id, kind, idempotency_key, request_hash, reference_type, reference_id)
        VALUES (${tenant.tenantId}::uuid, 'release', ${`release:${held.eventId}`}, ${'0'.repeat(64)}, 'usage_event', ${held.eventId})
        RETURNING id::text AS id`);
      await rawInsertPosting(tx, entry.id, ids.customer_reserved, 1n);
      await rawInsertPosting(tx, entry.id, ids.customer_available, -1n);
    });

    // A second reservation row pointing at the first one's reserve entry.
    const other = randomUUID();
    await t.prisma.$executeRaw(Prisma.sql`
      INSERT INTO reservations (tenant_id, api_key_id, usage_event_id, amount_ucr,
        rate_card_version_id, prompt_token_bound, max_output_tokens, status,
        expires_at, reserve_entry_id)
      SELECT tenant_id, api_key_id, ${other}::uuid, amount_ucr + 1,
        rate_card_version_id, prompt_token_bound, max_output_tokens, 'held',
        now() + interval '1 hour', reserve_entry_id
      FROM reservations WHERE id = ${held.reservationId}::uuid`);

    const found = await invariantsOf(t).reservationLedgerMismatches({
      tenantId: tenant.tenantId,
    });
    const byEvent = new Map(found.map((f) => [f.usageEventId, f.problems]));
    expect(byEvent.get(held.eventId)).toEqual(['held_but_resolved_in_ledger']);
    expect(byEvent.get(other)).toEqual([
      'reserve_entry_mismatch',
      'reserve_amount_mismatch',
    ]);
    expect(found).toHaveLength(2);
  });

  it('reservations ↔ ledger: an expired reservation whose late event settled directly passes', async () => {
    const r = await reserve();
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(await t.app.get(ReservationSweeper).sweepOnce()).toBe(1);
    expect(await t.app.get(UsageRecorder).record(eventFor(r.eventId))).toBe(
      'inserted',
    );
    expect(await failingChecks(t)).toEqual([]);
  });

  // ── Snapshot (I9 support) ─────────────────────────────────────────────

  it('snapshot: stable without writes, changes with a grant, tenant-scoped', async () => {
    await settledCall('success');
    const before = await invariantsOf(t).snapshot({
      tenantId: tenant.tenantId,
    });
    expect(
      await invariantsOf(t).snapshot({ tenantId: tenant.tenantId }),
    ).toEqual(before);
    expect(before).toMatchObject({ accounts: 8, charges: 1 });

    const other = await seedMockTenant(t.prisma, 'inv-other', { credits: '5' });
    expect(
      await invariantsOf(t).snapshot({ tenantId: tenant.tenantId }),
    ).toEqual(before);
    const global = await invariantsOf(t).snapshot();
    expect(global.accounts).toBe(16);

    await t.app.get(WalletService).grant(tenant.tenantId, {
      amount: '1',
      idempotency_key: `snap:${randomUUID()}`,
    });
    const after = await invariantsOf(t).snapshot({ tenantId: tenant.tenantId });
    expect(after.hash).not.toBe(before.hash);
    expect(after.entries).toBe(before.entries + 1);
    expect(other.tenantId).not.toBe(tenant.tenantId);
  });
});
