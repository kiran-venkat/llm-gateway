import * as request from 'supertest';
import { getQueueToken } from '@nestjs/bull';
import { Queue } from 'bull';
import { resetDb } from '../integration/helpers/db';
import { bootApp, TestApp } from '../integration/helpers/app';
import { flushRedis } from '../integration/helpers/redis';
import { seedMockTenant, SeededMockTenant } from '../integration/helpers/seed';
import { seedMockPricesAndDefaultCard } from '../integration/helpers/rate-card';
import { accountIds, balances } from '../integration/helpers/ledger';
import { failingChecks } from '../integration/helpers/invariants';
import { waitFor } from '../integration/helpers/wait';
import { parseCredits } from '../../src/modules/billing/credits.util';
import { SettlementService } from '../../src/modules/billing/settlement/settlement.service';
import { ReservationSweeper } from '../../src/modules/billing/reservations/reservation-sweeper';
import { BILLING_SETTLE_QUEUE } from '../../src/modules/billing/metering/metering.constants';

/**
 * Plan 6b §D 2–4: the settle step fails (a simulated DB error inside the
 * record transaction, injected with a spy on SettlementService.settle, as
 * slice 3 did on the repository). The inline record rolls back, the event
 * goes to the Bull `billing-settle` retry queue, and the sweeper is the last
 * resort. Reservation TTL is 2 s here.
 */

const ENDPOINT = '/v1/chat/completions';
const MODEL = 'mock-small';
const CREDITS = '100';
const TTL_SECONDS = 2;

// Each scenario takes < 10 s; fail fast (with the D4 step log) if one stalls.
jest.setTimeout(120_000);

describe('Settle failures: retry, permanent failure, retry after the sweep (slice 6b)', () => {
  let t: TestApp;
  let tenant: SeededMockTenant;
  let queue: Queue;
  let seq = 0;

  beforeAll(async () => {
    t = await bootApp({ reservationTtlSeconds: TTL_SECONDS });
    queue = t.app.get<Queue>(getQueueToken(BILLING_SETTLE_QUEUE));
  });

  afterAll(async () => {
    await t.drainQueues(30_000);
    await t.close();
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    await t.drainQueues(30_000);
    await resetDb(t.prisma);
    await flushRedis(t.redis);
    tenant = await seedMockTenant(t.prisma, 'fault-tenant', {
      credits: CREDITS,
    });
    await seedMockPricesAndDefaultCard(t.prisma);
  });

  afterEach(() => jest.restoreAllMocks());

  async function call(): Promise<string> {
    seq += 1;
    const res = await request(t.server)
      .post(ENDPOINT)
      .set('Authorization', `Bearer ${tenant.apiKey}`)
      .send({
        model: MODEL,
        max_tokens: 6,
        messages: [
          { role: 'user', content: `fault case ${seq} ${Date.now()}` },
        ],
      });
    expect(res.status).toBe(200);
    const id = res.headers['x-usage-event-id'];
    if (typeof id !== 'string') throw new Error('no X-Usage-Event-Id');
    return id;
  }

  const eventCount = (id: string) =>
    t.prisma.usageEvent.count({ where: { id } });
  const entryCount = (key: string) =>
    t.prisma.journalEntry.count({ where: { idempotencyKey: key } });

  async function attemptsMade(id: string): Promise<number> {
    const job = await queue.getJob(id);
    return job?.attemptsMade ?? 0;
  }

  it('D2: settle fails once → the billing-settle retry settles it exactly once', async () => {
    const settlement = t.app.get(SettlementService);
    const spy = jest
      .spyOn(settlement, 'settle')
      .mockRejectedValueOnce(new Error('simulated: settle DB failure'));

    const id = await call();
    await waitFor(async () => (await eventCount(id)) === 1, 15_000);
    await t.drainQueues(15_000);

    expect(spy.mock.calls.length).toBe(2); // inline (failed) + the retry job
    expect(await entryCount(`settle:${id}`)).toBe(1);
    const reservation = await t.prisma.reservation.findUnique({
      where: { usageEventId: id },
    });
    expect(reservation?.status).toBe('settled');
    const charge = await t.prisma.usageCharge.findUniqueOrThrow({
      where: { usageEventId: id },
    });
    const bal = await balances(t.prisma, tenant.tenantId);
    expect(bal.customer_reserved).toBe(0n);
    expect(bal.customer_available).toBe(
      parseCredits(CREDITS) - charge.totalUcr,
    );
    expect(await failingChecks(t, { sweepGraceSeconds: 0 })).toEqual([]);
  });

  it('D3: settle fails permanently → the sweeper expires and releases the reservation; the event is absent (slice 9 recon case)', async () => {
    const settlement = t.app.get(SettlementService);
    const spy = jest
      .spyOn(settlement, 'settle')
      .mockRejectedValue(new Error('simulated: permanent settle failure'));

    const id = await call();
    // The inline attempt failed and the retry job has failed at least once.
    await waitFor(async () => (await attemptsMade(id)) >= 1, 15_000);
    const reservation = await t.prisma.reservation.findUniqueOrThrow({
      where: { usageEventId: id },
    });
    expect(reservation.status).toBe('held');

    await waitFor(
      () => Date.now() > reservation.expiresAt.getTime() + 100,
      10_000,
    );
    expect(await t.app.get(ReservationSweeper).sweepOnce()).toBe(1);

    const after = await t.prisma.reservation.findUniqueOrThrow({
      where: { usageEventId: id },
    });
    expect(after.status).toBe('expired');
    expect(await entryCount(`expire:${reservation.id}`)).toBe(1);
    expect(await eventCount(id)).toBe(0);
    expect(await entryCount(`settle:${id}`)).toBe(0);
    const bal = await balances(t.prisma, tenant.tenantId);
    expect(bal.customer_reserved).toBe(0n);
    expect(bal.customer_available).toBe(parseCredits(CREDITS)); // not charged
    // The I4 gap is expected: there is no event, so nothing to check against.
    expect(await failingChecks(t, { sweepGraceSeconds: 0 })).toEqual([]);

    // Simulate the job exhausting its attempts: take it out of the queue so
    // the next backoff cannot land it. In production it would sit in Bull's
    // failed set after 10 attempts; slice 9 recon finds it from there (and
    // from requests vs usage_events).
    await waitFor(async () => {
      const job = await queue.getJob(id);
      if (!job) return true;
      try {
        await job.remove();
        return true;
      } catch {
        return false; // active right now; try again
      }
    }, 15_000);
    const settleCalls = spy.mock.calls.length;
    spy.mockRestore();
    await new Promise((r) => setTimeout(r, 1_500));
    expect(await eventCount(id)).toBe(0);
    process.stdout.write(
      `D3: settle attempts ${settleCalls} (inline + retries), event absent, reservation expired, customer charged 0\n`,
    );
  });

  it('D4: settle fails, the sweeper wins, then the retry lands → direct settle, reserved stays 0', async () => {
    const settlement = t.app.get(SettlementService);
    const original = settlement.settle.bind(settlement);
    let blocked = true;
    jest
      .spyOn(settlement, 'settle')
      .mockImplementation(
        async (...args: Parameters<SettlementService['settle']>) => {
          if (blocked) throw new Error('simulated: settle DB failure');
          return original(...args);
        },
      );

    const t0 = Date.now();
    const step = (name: string) =>
      process.stdout.write(`D4 +${Date.now() - t0} ms: ${name}\n`);
    const id = await call();
    step('response received');
    await waitFor(async () => (await attemptsMade(id)) >= 1, 15_000);
    step('retry job failed once');
    const reservation = await t.prisma.reservation.findUniqueOrThrow({
      where: { usageEventId: id },
    });
    await waitFor(
      () => Date.now() > reservation.expiresAt.getTime() + 100,
      10_000,
    );
    expect(await t.app.get(ReservationSweeper).sweepOnce()).toBe(1);
    expect(
      (
        await t.prisma.reservation.findUniqueOrThrow({
          where: { id: reservation.id },
        })
      ).status,
    ).toBe('expired');

    step('swept');
    blocked = false; // the next backoff attempt lands
    await waitFor(async () => (await eventCount(id)) === 1, 20_000);
    step('event landed');
    await t.drainQueues(15_000);

    expect(await entryCount(`expire:${reservation.id}`)).toBe(1);
    expect(await entryCount(`settle:${id}`)).toBe(1);
    expect(await entryCount(`release:${id}`)).toBe(0);
    // The direct settle took the charge from available, not from reserved.
    const settle = await t.prisma.journalEntry.findUniqueOrThrow({
      where: { idempotencyKey: `settle:${id}` },
      include: { postings: true },
    });
    const ids = await accountIds(t.prisma, tenant.tenantId);
    expect(
      settle.postings.some((p) => p.accountId === ids.customer_reserved),
    ).toBe(false);
    const charge = await t.prisma.usageCharge.findUniqueOrThrow({
      where: { usageEventId: id },
    });
    expect(charge.billable).toBe(true);
    expect(charge.journalEntryId).toBe(settle.id);
    const bal = await balances(t.prisma, tenant.tenantId);
    expect(bal.customer_reserved).toBe(0n);
    expect(bal.customer_available).toBe(
      parseCredits(CREDITS) - charge.totalUcr,
    );
    expect(bal.write_off).toBe(0n);
    expect(await failingChecks(t, { sweepGraceSeconds: 0 })).toEqual([]);
  });
});
