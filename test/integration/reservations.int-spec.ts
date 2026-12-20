import * as http from 'http';
import { AddressInfo } from 'net';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import { resetDb } from './helpers/db';
import { bootApp, TestApp } from './helpers/app';
import { flushRedis } from './helpers/redis';
import { seedMockTenant, SeededMockTenant } from './helpers/seed';
import { seedMockPricesAndDefaultCard } from './helpers/rate-card';
import { accountIds, balances, rawEntry } from './helpers/ledger';
import { bufferText, parseSse } from './helpers/sse';
import { waitFor } from './helpers/wait';
import { parseCredits } from '../../src/modules/billing/credits.util';
import {
  findBalanceDrift,
  findUnbalancedEntries,
} from '../../src/modules/billing/ledger/ledger-invariants';
import { MockAdapter } from '../../src/modules/providers/adapters/mock/mock.adapter';
import { ReservationService } from '../../src/modules/billing/reservations/reservation.service';
import { ReservationSweeper } from '../../src/modules/billing/reservations/reservation-sweeper';
import { UsageRecorder } from '../../src/modules/billing/metering/usage-recorder.service';
import { buildUsageEvent } from '../../src/modules/billing/metering/usage-event.mapping';

const ENDPOINT = '/v1/chat/completions';
const MODEL = 'mock-small';
const CREDITS = '1000';

describe('Reservations: reserve, settle, release, overrun, sweep (slice 6a)', () => {
  let t: TestApp;
  let tenant: SeededMockTenant;
  let seq = 0;

  /** Unique prompt per call so the response cache never masks a scenario. */
  function prompt(directives = ''): string {
    seq += 1;
    return `reserve case ${seq} ${Date.now()} ${directives}`.trim();
  }

  function post(body: Record<string, unknown>) {
    return request(t.server)
      .post(ENDPOINT)
      .set('Authorization', `Bearer ${tenant.apiKey}`)
      .send(body);
  }

  function postStream(body: Record<string, unknown>) {
    return post({ ...body, stream: true })
      .buffer(true)
      .parse(bufferText);
  }

  /** Start listening on an ephemeral port (for raw http clients). */
  async function baseUrl(): Promise<{ port: number }> {
    const server = t.server.listening ? t.server : t.server.listen(0);
    await new Promise<void>((resolve) =>
      server.listening ? resolve() : server.once('listening', () => resolve()),
    );
    return { port: (server.address() as AddressInfo).port };
  }

  function eventIdOf(res: { headers: Record<string, unknown> }): string {
    const id = res.headers['x-usage-event-id'];
    if (typeof id !== 'string') throw new Error('no X-Usage-Event-Id header');
    return id;
  }

  async function waitForEvent(id: string): Promise<void> {
    await waitFor(
      async () => (await t.prisma.usageEvent.count({ where: { id } })) === 1,
      10_000,
    );
    await t.drainQueues();
  }

  async function chargeOf(id: string) {
    const charge = await t.prisma.usageCharge.findUnique({
      where: { usageEventId: id },
    });
    if (!charge) throw new Error(`no charge for ${id}`);
    return charge;
  }

  async function reservationOf(eventId: string) {
    return t.prisma.reservation.findUnique({
      where: { usageEventId: eventId },
    });
  }

  async function entriesFor(referenceId: string) {
    return t.prisma.journalEntry.findMany({
      where: { referenceId },
      orderBy: { postedAt: 'asc' },
      select: { kind: true, idempotencyKey: true },
    });
  }

  async function expectInvariants(): Promise<void> {
    expect(await findUnbalancedEntries(t.prisma)).toEqual([]);
    expect(await findBalanceDrift(t.prisma)).toEqual([]);
  }

  async function available(): Promise<bigint> {
    return (await balances(t.prisma, tenant.tenantId)).customer_available;
  }

  async function reserved(): Promise<bigint> {
    return (await balances(t.prisma, tenant.tenantId)).customer_reserved;
  }

  beforeAll(async () => {
    t = await bootApp();
  });

  afterAll(async () => {
    await t.drainQueues();
    await t.close();
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    await t.drainQueues();
    await resetDb(t.prisma);
    await flushRedis(t.redis);
    tenant = await seedMockTenant(t.prisma, 'mock-tenant', {
      credits: CREDITS,
    });
    await seedMockPricesAndDefaultCard(t.prisma);
  });

  // ── Criterion 1: success ───────────────────────────────────────────────

  it('non-stream success: reserve then settle, charge linked to its journal, I1/I2 hold', async () => {
    const res = await post({
      model: MODEL,
      max_tokens: 10,
      messages: [{ role: 'user', content: prompt() }],
    });
    expect(res.status).toBe(200);
    expect(res.headers['x-credits-reserved']).toMatch(/^\d+(\.\d+)?$/);
    expect(res.headers['x-credits-available']).toMatch(/^\d+(\.\d+)?$/);
    const eventId = eventIdOf(res);
    await waitForEvent(eventId);

    const charge = await chargeOf(eventId);
    expect(charge.billable).toBe(true);
    expect(charge.journalEntryId).not.toBeNull();
    const reservation = await reservationOf(eventId);
    expect(reservation?.status).toBe('settled');
    expect(reservation?.resolvedAt).not.toBeNull();

    const entries = await entriesFor(eventId);
    expect(entries.map((e) => e.kind)).toEqual(['reserve', 'settle']);
    expect(entries.map((e) => e.idempotencyKey)).toEqual([
      `reserve:${eventId}`,
      `settle:${eventId}`,
    ]);
    const total = charge.totalUcr;
    expect(await available()).toBe(parseCredits(CREDITS) - total);
    expect(await reserved()).toBe(0n);
    expect((await balances(t.prisma, tenant.tenantId)).revenue_usage).toBe(
      total,
    );
    await expectInvariants();
  });

  it('stream success: reserve then settle, available = F − charge, reserved back to 0', async () => {
    const res = await postStream({
      model: MODEL,
      max_tokens: 10,
      messages: [{ role: 'user', content: prompt() }],
    });
    expect(res.status).toBe(200);
    const events = parseSse(res.body as string);
    expect(events[events.length - 1]).toBe('[DONE]');
    // Headers set before the first byte.
    expect(res.headers['x-credits-reserved']).toBeDefined();
    expect(res.headers['x-credits-available']).toBeDefined();
    const eventId = eventIdOf(res);
    await waitForEvent(eventId);

    const charge = await chargeOf(eventId);
    expect(charge.journalEntryId).not.toBeNull();
    expect((await reservationOf(eventId))?.status).toBe('settled');
    expect(await available()).toBe(parseCredits(CREDITS) - charge.totalUcr);
    expect(await reserved()).toBe(0n);
    await expectInvariants();
  });

  it('the response headers are credit strings for the reservation and the remaining available', async () => {
    const res = await post({
      model: MODEL,
      max_tokens: 10,
      messages: [{ role: 'user', content: prompt() }],
    });
    const reservation = await reservationOf(eventIdOf(res));
    expect(res.headers['x-credits-reserved']).toBe(
      String(Number(reservation?.amountUcr) / 1e6),
    );
    expect(parseCredits(res.headers['x-credits-available'] as string)).toBe(
      parseCredits(CREDITS) - (reservation?.amountUcr ?? 0n),
    );
  });

  // ── Criterion 2: failure policy ────────────────────────────────────────

  it('pre-output failure → released in full, charge 0 with reason pre_output_error', async () => {
    const res = await post({
      model: MODEL,
      max_tokens: 10,
      messages: [{ role: 'user', content: prompt('[[mock:fail_before]]') }],
    });
    expect(res.status).toBe(503);
    const eventId = eventIdOf(res);
    await waitForEvent(eventId);

    const charge = await chargeOf(eventId);
    expect(charge.totalUcr).toBe(0n);
    expect(charge.nonBillableReason).toBe('pre_output_error');
    expect((await reservationOf(eventId))?.status).toBe('released');
    expect((await entriesFor(eventId)).map((e) => e.kind)).toEqual([
      'reserve',
      'release',
    ]);
    expect(await available()).toBe(parseCredits(CREDITS));
    expect(await reserved()).toBe(0n);
    await expectInvariants();
  });

  it('midstream failure is charged for the tokens delivered', async () => {
    const res = await postStream({
      model: MODEL,
      max_tokens: 10,
      messages: [{ role: 'user', content: prompt('[[mock:fail_after=3]]') }],
    });
    const eventId = eventIdOf(res);
    await waitForEvent(eventId);
    const charge = await chargeOf(eventId);
    expect(charge.billable).toBe(true);
    expect(charge.totalUcr).toBeGreaterThan(0n);
    expect((await reservationOf(eventId))?.status).toBe('settled');
    expect(await available()).toBe(parseCredits(CREDITS) - charge.totalUcr);
    expect(await reserved()).toBe(0n);
    await expectInvariants();
  });

  it('midstream with charge_partial_on_provider_error = false → released, reason partial_waived', async () => {
    await t.prisma.billingAccount.update({
      where: { tenantId: tenant.tenantId },
      data: { chargePartialOnProviderError: false },
    });
    const res = await postStream({
      model: MODEL,
      max_tokens: 10,
      messages: [{ role: 'user', content: prompt('[[mock:fail_after=3]]') }],
    });
    const eventId = eventIdOf(res);
    await waitForEvent(eventId);
    const charge = await chargeOf(eventId);
    expect(charge.billable).toBe(false);
    expect(charge.nonBillableReason).toBe('partial_waived');
    expect(charge.totalUcr).toBe(0n);
    expect((await reservationOf(eventId))?.status).toBe('released');
    expect(await available()).toBe(parseCredits(CREDITS));
    expect(await reserved()).toBe(0n);
    await expectInvariants();
  });

  it('a client disconnect is charged even when partial charges are waived', async () => {
    await t.prisma.billingAccount.update({
      where: { tenantId: tenant.tenantId },
      data: { chargePartialOnProviderError: false },
    });
    const body = JSON.stringify({
      model: MODEL,
      max_tokens: 200,
      stream: true,
      messages: [{ role: 'user', content: prompt('[[mock:slow=30]]') }],
    });
    const { port } = await baseUrl();
    const eventId = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: ENDPOINT,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${tenant.apiKey}`,
          },
        },
        (res) => {
          const id = res.headers['x-usage-event-id'];
          res.once('data', () => {
            req.destroy();
            resolve(String(id));
          });
          res.on('error', () => undefined);
        },
      );
      req.on('error', () => undefined);
      req.on('close', () => undefined);
      req.setTimeout(10_000, () => reject(new Error('timeout')));
      req.end(body);
    });
    await waitForEvent(eventId);
    const row = await t.prisma.usageEvent.findUnique({
      where: { id: eventId },
    });
    expect(row?.outcome).toBe('client_disconnected');
    const charge = await chargeOf(eventId);
    expect(charge.billable).toBe(true);
    expect(charge.journalEntryId).not.toBeNull();
    expect(charge.totalUcr).toBeGreaterThan(0n);
    expect(await reserved()).toBe(0n);
    await expectInvariants();
  });

  // ── Criterion 3: cache hit never reserves ──────────────────────────────

  it('a cache hit takes no reservation, no journal, and is charged 0 with reason cache_hit', async () => {
    const body = {
      model: MODEL,
      max_tokens: 10,
      messages: [{ role: 'user', content: prompt() }],
    };
    const first = await post(body);
    expect(first.status).toBe(200);
    await waitForEvent(eventIdOf(first));

    // The cache job runs after the first response; poll until a hit.
    let hit: request.Response | undefined;
    await waitFor(async () => {
      const again = await post(body);
      if (again.headers['x-cache-hit'] === 'true') hit = again;
      return hit !== undefined;
    }, 10_000);
    const hitId = eventIdOf(hit!);
    await t.drainQueues();

    const charge = await chargeOf(hitId);
    expect(charge.nonBillableReason).toBe('cache_hit');
    expect(charge.totalUcr).toBe(0n);
    expect(await reservationOf(hitId)).toBeNull();
    expect(await entriesFor(hitId)).toEqual([]);
    await expectInvariants();
  });

  // ── Criterion 4: rejections ────────────────────────────────────────────

  it('insufficient credits → 402 with the error body; the provider is not called; nothing is metered', async () => {
    const tiny = await seedMockTenant(t.prisma, 'tiny-tenant', {
      credits: '0.0001',
    });
    const spy = jest.spyOn(MockAdapter.prototype, 'complete');
    const streamSpy = jest.spyOn(MockAdapter.prototype, 'completeStream');
    const eventsBefore = await t.prisma.usageEvent.count();

    const res = await request(t.server)
      .post(ENDPOINT)
      .set('Authorization', `Bearer ${tiny.apiKey}`)
      .send({
        model: MODEL,
        max_tokens: 10,
        messages: [{ role: 'user', content: prompt() }],
      });
    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({
      error: 'insufficient_credits',
      message: expect.any(String),
      required_credits: expect.any(String),
      available_credits: '0.000100',
      request_id: expect.any(String),
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(spy).not.toHaveBeenCalled();
    expect(streamSpy).not.toHaveBeenCalled();
    expect(await t.prisma.usageEvent.count()).toBe(eventsBefore);
    expect(
      await t.prisma.reservation.count({ where: { tenantId: tiny.tenantId } }),
    ).toBe(0);
  });

  it('an unpriced model → 422 model_not_priced, the provider is not called, nothing is metered', async () => {
    const spy = jest.spyOn(MockAdapter.prototype, 'complete');
    const res = await post({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: prompt() }],
    });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      error: 'model_not_priced',
      provider: 'openai',
      model: 'gpt-4o-mini',
    });
    expect(spy).not.toHaveBeenCalled();
    expect(await t.prisma.usageEvent.count()).toBe(0);
  });

  // ── Criterion 5: overrun ───────────────────────────────────────────────

  it('overrun with ample headroom: charge > reservation, settled from reserved and available, no write-off', async () => {
    const res = await post({
      model: MODEL,
      max_tokens: 10,
      messages: [{ role: 'user', content: prompt('[[mock:overrun=50]]') }],
    });
    expect(res.status).toBe(200);
    const eventId = eventIdOf(res);
    await waitForEvent(eventId);

    const reservation = await reservationOf(eventId);
    const charge = await chargeOf(eventId);
    expect(charge.totalUcr).toBeGreaterThan(reservation?.amountUcr ?? 0n);
    expect(reservation?.status).toBe('settled');
    expect(reservation?.writtenOffUcr).toBe(0n);
    expect(await available()).toBe(parseCredits(CREDITS) - charge.totalUcr);
    expect(await reserved()).toBe(0n);
    await expectInvariants();
  });

  it('overrun with zero headroom after the reservation: the excess is written off, revenue = A, available ≥ 0', async () => {
    const message = prompt('[[mock:overrun=50]]');
    const body = {
      model: MODEL,
      max_tokens: 10,
      'x-no-cache': true,
      messages: [{ role: 'user', content: message }],
    };
    // Learn R for this exact request (same message, same max_tokens).
    const first = await post(body);
    await waitForEvent(eventIdOf(first));
    const reservedUcr = parseCredits(
      first.headers['x-credits-reserved'] as string,
    );

    // Drain customer_available to exactly R, so the next reserve leaves 0.
    const ids = await accountIds(t.prisma, tenant.tenantId);
    const drain = (await available()) - reservedUcr;
    expect(drain).toBeGreaterThanOrEqual(0n);
    await rawEntry(t.prisma, tenant.tenantId, [
      [ids.customer_available, drain],
      [ids.grants as string, -drain],
    ]);
    expect(await available()).toBe(reservedUcr);

    const second = await post(body);
    expect(second.status).toBe(200);
    const eventId = eventIdOf(second);
    await waitForEvent(eventId);

    const reservation = await reservationOf(eventId);
    const charge = await chargeOf(eventId);
    expect(reservation?.status).toBe('settled');
    expect(reservation?.amountUcr).toBe(reservedUcr);
    expect(charge.totalUcr).toBeGreaterThan(reservedUcr);
    expect(reservation?.writtenOffUcr).toBe(charge.totalUcr - reservedUcr);
    expect(reservation?.writtenOffUcr ?? 0n).toBeGreaterThan(0n);
    expect(await available()).toBe(0n);
    expect(await reserved()).toBe(0n);
    expect((await balances(t.prisma, tenant.tenantId)).write_off).toBe(
      reservation?.writtenOffUcr,
    );
    await expectInvariants();
  });

  // ── Criterion 6: max_tokens injection ──────────────────────────────────

  it('a request without max_tokens reaches the provider with the tenant default, and the reservation uses it', async () => {
    await t.prisma.billingAccount.update({
      where: { tenantId: tenant.tenantId },
      data: { defaultMaxTokens: 7 },
    });
    const res = await post({
      model: MODEL,
      messages: [{ role: 'user', content: prompt() }],
    });
    expect(res.status).toBe(200);
    // The mock produces max_tokens completion tokens.
    expect(res.body.usage.completion_tokens).toBe(7);
    const eventId = eventIdOf(res);
    await waitForEvent(eventId);
    const reservation = await reservationOf(eventId);
    expect(reservation?.maxOutputTokens).toBe(7);
    await expectInvariants();
  });

  // ── Replay (criterion 8) ───────────────────────────────────────────────

  it('record() the same event three times → one settle entry; balances unchanged after the first', async () => {
    const recorder = t.app.get(UsageRecorder);
    const event = buildUsageEvent({
      id: randomUUID(),
      tenantId: tenant.tenantId,
      apiKeyId: tenant.apiKeyId,
      clientRequestId: null,
      provider: 'mock',
      model: MODEL,
      requestedModel: MODEL,
      stream: false,
      cacheHit: false,
      outcome: 'success',
      promptTokens: 12,
      completionTokens: 8,
      usageSource: 'provider',
      occurredAt: new Date(),
      providerCostUsdMicros: 0,
    });
    expect(await recorder.record(event)).toBe('inserted');
    const after1 = await balances(t.prisma, tenant.tenantId);
    expect(await recorder.record(event)).toBe('duplicate');
    expect(await recorder.record(event)).toBe('duplicate');
    expect(await balances(t.prisma, tenant.tenantId)).toEqual(after1);
    const settles = await t.prisma.journalEntry.count({
      where: { idempotencyKey: `settle:${event.id}` },
    });
    expect(settles).toBe(1);
    await expectInvariants();
  });

  // ── Criterion 10: concurrent mix against a wallet that can afford ~60 ──

  it('100 concurrent mixed requests on a 60-credit wallet: some 402s, no 5xx, available ≥ 0, every reservation resolved, I1/I2 hold', async () => {
    const wallet = await seedMockTenant(t.prisma, 'wallet-60', {
      credits: '60',
    });
    const { port } = await baseUrl();
    const url = `http://127.0.0.1:${port}`;
    const N = 100;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 100 });
    const responses = await Promise.all(
      Array.from({ length: N }, (_, i) => {
        const stream = i % 2 === 0;
        const req = request(url)
          .post(ENDPOINT)
          .agent(agent)
          .set('Authorization', `Bearer ${wallet.apiKey}`)
          .send({
            model: MODEL,
            max_tokens: 600,
            stream,
            messages: [{ role: 'user', content: prompt() }],
          });
        return stream ? req.buffer(true).parse(bufferText) : req;
      }),
    );
    agent.destroy();

    const statuses = responses.map((r) => r.status);
    expect(statuses.every((s) => s === 200 || s === 402)).toBe(true);
    const ok = statuses.filter((s) => s === 200).length;
    expect(ok).toBeGreaterThan(0);
    expect(ok).toBeLessThan(N);

    await waitFor(
      async () =>
        (await t.prisma.usageEvent.count({
          where: { tenantId: wallet.tenantId },
        })) === ok,
      30_000,
    );
    await t.drainQueues(20_000);
    await t.app.get(ReservationSweeper).sweepOnce();

    expect(
      await t.prisma.reservation.count({
        where: { tenantId: wallet.tenantId, status: 'held' },
      }),
    ).toBe(0);
    const bal = await balances(t.prisma, wallet.tenantId);
    expect(bal.customer_available).toBeGreaterThanOrEqual(0n);
    expect(bal.customer_reserved).toBe(0n);
    const charges = await t.prisma.usageCharge.aggregate({
      where: { tenantId: wallet.tenantId },
      _sum: { totalUcr: true },
    });
    expect(bal.customer_available).toBe(
      parseCredits('60') - (charges._sum.totalUcr ?? 0n),
    );
    await expectInvariants();
  }, 120_000);
});

describe('Reservation sweeper (plan 6a, criterion 7)', () => {
  let t: TestApp;
  let tenant: SeededMockTenant;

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
    tenant = await seedMockTenant(t.prisma, 'sweep-tenant', {
      credits: CREDITS,
    });
    await seedMockPricesAndDefaultCard(t.prisma);
  });

  async function reserveOne(eventId = randomUUID()) {
    const reservation = await t.app.get(ReservationService).reserve({
      tenantId: tenant.tenantId,
      apiKeyId: tenant.apiKeyId,
      usageEventId: eventId,
      provider: 'mock',
      model: MODEL,
      messages: [{ content: 'sweep me' }],
      maxTokens: 10,
      at: new Date(),
    });
    return { eventId, reservation };
  }

  function eventFor(eventId: string, completionTokens = 3) {
    return buildUsageEvent({
      id: eventId,
      tenantId: tenant.tenantId,
      apiKeyId: tenant.apiKeyId,
      clientRequestId: null,
      provider: 'mock',
      model: MODEL,
      requestedModel: MODEL,
      stream: false,
      cacheHit: false,
      outcome: 'success',
      promptTokens: 2,
      completionTokens,
      usageSource: 'provider',
      occurredAt: new Date(),
      providerCostUsdMicros: 0,
    });
  }

  it('a held reservation whose event never arrives is expired and released by sweepOnce()', async () => {
    const { eventId, reservation } = await reserveOne();
    expect(await balances(t.prisma, tenant.tenantId)).toMatchObject({
      customer_reserved: reservation.amountUcr,
    });
    await new Promise((r) => setTimeout(r, 1_200));

    expect(await t.app.get(ReservationSweeper).sweepOnce()).toBe(1);
    const row = await t.prisma.reservation.findUnique({
      where: { usageEventId: eventId },
    });
    expect(row?.status).toBe('expired');
    expect(row?.resolvedAt).not.toBeNull();
    const bal = await balances(t.prisma, tenant.tenantId);
    expect(bal.customer_reserved).toBe(0n);
    expect(bal.customer_available).toBe(parseCredits(CREDITS));
    expect(await findBalanceDrift(t.prisma)).toEqual([]);
  });

  it('an event that arrives after expiry settles directly from available; reserved stays 0 (no double release)', async () => {
    const { eventId } = await reserveOne();
    await new Promise((r) => setTimeout(r, 1_200));
    await t.app.get(ReservationSweeper).sweepOnce();

    const result = await t.app.get(UsageRecorder).record(eventFor(eventId));
    expect(result).toBe('inserted');
    const charge = await t.prisma.usageCharge.findUnique({
      where: { usageEventId: eventId },
    });
    expect(charge?.billable).toBe(true);
    expect(charge?.journalEntryId).not.toBeNull();
    const bal = await balances(t.prisma, tenant.tenantId);
    expect(bal.customer_reserved).toBe(0n);
    expect(bal.customer_available).toBe(
      parseCredits(CREDITS) - (charge?.totalUcr ?? 0n),
    );
    const reservation = await t.prisma.reservation.findUnique({
      where: { usageEventId: eventId },
    });
    expect(reservation?.status).toBe('expired');
    expect(
      await t.prisma.journalEntry.count({
        where: { idempotencyKey: { startsWith: 'release:' } },
      }),
    ).toBe(0);
    expect(await findBalanceDrift(t.prisma)).toEqual([]);
  });

  it('a settle racing the sweep on the same reservation: exactly one resolves it, no deadlock (50×)', async () => {
    const sweeper = t.app.get(ReservationSweeper);
    const recorder = t.app.get(UsageRecorder);
    for (let i = 0; i < 50; i += 1) {
      const { eventId, reservation } = await reserveOne();
      await new Promise((r) => setTimeout(r, 1_100));
      await Promise.all([
        recorder.record(eventFor(eventId)),
        sweeper.sweepOnce(),
      ]);
      const row = await t.prisma.reservation.findUnique({
        where: { usageEventId: eventId },
      });
      expect(['settled', 'expired']).toContain(row?.status);
      const count = (key: string) =>
        t.prisma.journalEntry.count({ where: { idempotencyKey: key } });
      const settles = await count(`settle:${eventId}`);
      const expires = await count(`expire:${reservation.reservationId}`);
      if (row?.status === 'settled') {
        // The settle won the lock: charged once, nothing expired.
        expect(settles).toBe(1);
        expect(expires).toBe(0);
      } else {
        // The sweep won: released once, then the late event is charged once
        // directly from available (the charge is 1 settle entry).
        expect(expires).toBe(1);
        expect(settles).toBe(1);
      }
      expect(
        (await balances(t.prisma, tenant.tenantId)).customer_reserved,
      ).toBe(0n);
    }
    expect(await findUnbalancedEntries(t.prisma)).toEqual([]);
    expect(await findBalanceDrift(t.prisma)).toEqual([]);
    expect(
      (await balances(t.prisma, tenant.tenantId)).customer_available,
    ).toBeGreaterThanOrEqual(0n);
  }, 180_000);

  it('sweeper never touches held reservations that are not yet overdue', async () => {
    const { reservation } = await reserveOne();
    expect(await t.app.get(ReservationSweeper).sweepOnce()).toBe(0);
    const row = await t.prisma.reservation.findUnique({
      where: { id: reservation.reservationId },
    });
    expect(row?.status).toBe('held');
  });
});
