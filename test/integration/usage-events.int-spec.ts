import { seedDefaultRateCard } from '../../scripts/seed-rate-card';
import { randomUUID } from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as request from 'supertest';
import { UsageEvent as UsageEventRow } from '@prisma/client';
import { UsageRecorder } from '../../src/modules/billing/metering/usage-recorder.service';
import { UsageEventsRepository } from '../../src/modules/billing/metering/usage-events.repository';
import { UsageEvent } from '../../src/modules/billing/metering/usage-event.types';
import { usageEventPayloadHash } from '../../src/modules/billing/metering/usage-event-hash.util';
import { CostCalculatorService } from '../../src/modules/usage/cost-calculator.service';
import { resetDb } from './helpers/db';
import { bootApp, TestApp } from './helpers/app';
import { flushRedis } from './helpers/redis';
import { seedMockTenant, SeededMockTenant } from './helpers/seed';
import { bufferText } from './helpers/sse';
import { waitFor } from './helpers/wait';

const ENDPOINT = '/v1/chat/completions';
const MODEL = 'mock-small';
const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Billing slice 3: every request that reaches GatewayService, and every
 * cache hit, writes exactly one immutable usage_events row keyed by the
 * server-generated X-Usage-Event-Id. Mock provider only.
 */
describe('Usage events: idempotent metering (slice 3)', () => {
  let t: TestApp;
  let tenant: SeededMockTenant;
  let seq = 0;

  function prompt(directives = ''): string {
    seq += 1;
    return `usage ${seq} ${Date.now()} ${randomUUID()} ${directives}`.trim();
  }

  /** The mock's prompt-token count: ceil(chars / 4) with directives stripped. */
  function promptTokensOf(content: string): number {
    return Math.ceil(
      content.replace(/\[\[mock:[^\]]*\]\]/g, '').trim().length / 4,
    );
  }

  function post(
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) {
    let req = request(t.server)
      .post(ENDPOINT)
      .set('Authorization', `Bearer ${tenant.apiKey}`);
    for (const [name, value] of Object.entries(headers)) {
      req = req.set(name, value);
    }
    return req.send(body);
  }

  async function postStream(
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) {
    return post({ ...body, stream: true }, headers)
      .buffer(true)
      .parse(bufferText);
  }

  function eventIdOf(res: { headers: Record<string, unknown> }): string {
    const id = res.headers['x-usage-event-id'];
    if (typeof id !== 'string') throw new Error('no X-Usage-Event-Id header');
    return id;
  }

  /** Wait for the event row, let any (wrong) extra write land, return it. */
  async function eventFor(id: string): Promise<UsageEventRow> {
    await waitFor(
      async () => (await t.prisma.usageEvent.count({ where: { id } })) === 1,
    );
    await t.drainQueues();
    return t.prisma.usageEvent.findUniqueOrThrow({ where: { id } });
  }

  function eventCount(): Promise<number> {
    return t.prisma.usageEvent.count();
  }

  function makeEvent(overrides: Partial<UsageEvent> = {}): UsageEvent {
    const now = new Date();
    return {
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
      promptTokens: 10,
      completionTokens: 4,
      usageSource: 'provider',
      occurredAt: new Date(now.getTime() - 500).toISOString(),
      completedAt: now.toISOString(),
      providerCostUsdMicros: 18,
      ...overrides,
    };
  }

  /** Listen on an ephemeral port once; return the base URL. */
  async function baseUrl(): Promise<{ port: number; url: string }> {
    const server = t.server.listening ? t.server : t.server.listen(0);
    await new Promise<void>((resolve) =>
      server.listening ? resolve() : server.once('listening', () => resolve()),
    );
    const { port } = server.address() as AddressInfo;
    return { port, url: `http://127.0.0.1:${port}` };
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
    tenant = await seedMockTenant(t.prisma);
    await t.prisma.modelPricing.create({
      data: {
        provider: 'mock',
        model: MODEL,
        inputCostPer1kTokens: 0.001,
        outputCostPer1kTokens: 0.002,
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    await seedDefaultRateCard(t.prisma, { markupBps: 2000 });
    await t.app.get(CostCalculatorService).refreshPricing();
  });

  // ── 1. One row per request, every outcome ──────────────────────────────

  describe('one row per request for every outcome', () => {
    it('non-stream success → success, provider tokens, COGS in micro-USD', async () => {
      const content = prompt();
      const res = await post({
        model: MODEL,
        messages: [{ role: 'user', content }],
        max_tokens: 5,
      });
      expect(res.status).toBe(200);

      const row = await eventFor(eventIdOf(res));
      expect(row).toMatchObject({
        tenantId: tenant.tenantId,
        apiKeyId: tenant.apiKeyId,
        provider: 'mock',
        model: MODEL,
        requestedModel: MODEL,
        stream: false,
        cacheHit: false,
        outcome: 'success',
        promptTokens: promptTokensOf(content),
        completionTokens: 5,
        usageSource: 'provider',
        clockSkewClamped: false,
      });
      // (p × 0.001 + 5 × 0.002) / 1000 USD → micro-USD
      const expected = Math.round(
        ((promptTokensOf(content) * 0.001 + 5 * 0.002) / 1000) * 1e6,
      );
      expect(row.providerCostUsdMicros).toBe(BigInt(expected));
      expect(row.payloadHash).toMatch(/^[0-9a-f]{64}$/);
      expect(await eventCount()).toBe(1);
    });

    it('stream success → success with provider-reported tokens', async () => {
      const content = prompt();
      const res = await postStream({
        model: MODEL,
        messages: [{ role: 'user', content }],
        max_tokens: 6,
      });
      expect(res.status).toBe(200);

      const row = await eventFor(eventIdOf(res));
      expect(row).toMatchObject({
        stream: true,
        outcome: 'success',
        promptTokens: promptTokensOf(content),
        completionTokens: 6,
        usageSource: 'provider',
      });
      expect(row.providerCostUsdMicros).toBeGreaterThan(BigInt(0));
      expect(await eventCount()).toBe(1);
    });

    it('[[mock:fail_before]] stream → 503 and provider_error_before_output, 0 COGS', async () => {
      const content = prompt('[[mock:fail_before]]');
      const res = await post({
        model: MODEL,
        messages: [{ role: 'user', content }],
        stream: true,
      });
      expect(res.status).toBe(503);

      const row = await eventFor(eventIdOf(res));
      expect(row).toMatchObject({
        stream: true,
        outcome: 'provider_error_before_output',
        promptTokens: promptTokensOf(content),
        completionTokens: 0,
        usageSource: 'estimated',
        providerCostUsdMicros: BigInt(0),
      });
      expect(await eventCount()).toBe(1);
    });

    it('[[mock:fail_before]] non-stream → 503 and provider_error_before_output', async () => {
      const content = prompt('[[mock:fail_before]]');
      const res = await post({
        model: MODEL,
        messages: [{ role: 'user', content }],
      });
      expect(res.status).toBe(503);

      const row = await eventFor(eventIdOf(res));
      expect(row).toMatchObject({
        stream: false,
        outcome: 'provider_error_before_output',
        promptTokens: promptTokensOf(content),
        completionTokens: 0,
        usageSource: 'estimated',
        providerCostUsdMicros: BigInt(0),
      });
      expect(await eventCount()).toBe(1);
    });

    it('[[mock:fail_after=3]] stream → provider_error_midstream with estimated completion', async () => {
      const content = prompt('[[mock:fail_after=3]]');
      const res = await postStream({
        model: MODEL,
        messages: [{ role: 'user', content }],
        max_tokens: 10,
      });
      expect(res.status).toBe(200);

      const row = await eventFor(eventIdOf(res));
      expect(row).toMatchObject({
        stream: true,
        outcome: 'provider_error_midstream',
        promptTokens: promptTokensOf(content),
        // 'tok1 tok2 tok3 ' = 15 chars delivered → ceil(15 / 4)
        completionTokens: 4,
        usageSource: 'estimated',
      });
      expect(row.providerCostUsdMicros).toBeGreaterThan(BigInt(0));
      expect(await eventCount()).toBe(1);
    });

    it('client disconnect mid-stream ([[mock:slow=200]]) → client_disconnected', async () => {
      const { port } = await baseUrl();
      const maxTokens = 1000;
      const body = JSON.stringify({
        model: MODEL,
        messages: [{ role: 'user', content: prompt('[[mock:slow=200]]') }],
        max_tokens: maxTokens,
        stream: true,
      });

      const eventId = await new Promise<string>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path: ENDPOINT,
            method: 'POST',
            headers: {
              Authorization: `Bearer ${tenant.apiKey}`,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
            },
          },
          (res) => {
            const id = String(res.headers['x-usage-event-id']);
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => {
              text += chunk;
              if ((text.match(/"content":"tok/g) ?? []).length >= 2) {
                req.destroy();
                resolve(id);
              }
            });
            res.on('error', () => undefined); // expected after destroy()
          },
        );
        req.on('error', (err: NodeJS.ErrnoException) => {
          if (!req.destroyed) reject(err);
        });
        req.end(body);
      });

      const row = await eventFor(eventId);
      expect(row).toMatchObject({
        stream: true,
        outcome: 'client_disconnected',
        usageSource: 'estimated',
      });
      expect(row.completionTokens).toBeGreaterThan(0);
      expect(row.completionTokens).toBeLessThan(maxTokens);
      expect(await eventCount()).toBe(1);
    });

    it('cache hit → cache_hit with the cached usage, 0 COGS', async () => {
      const content = prompt();
      const body = {
        model: MODEL,
        messages: [{ role: 'user', content }],
        max_tokens: 3,
      };
      const miss = await post(body);
      expect(miss.status).toBe(200);
      expect(miss.headers['x-cache-hit']).toBe('false');
      await eventFor(eventIdOf(miss));
      await t.drainQueues(); // CacheJob writes the entry asynchronously

      const hit = await post(body);
      expect(hit.status).toBe(200);
      expect(hit.headers['x-cache-hit']).toBe('true');

      const row = await eventFor(eventIdOf(hit));
      expect(row).toMatchObject({
        stream: false,
        cacheHit: true,
        outcome: 'cache_hit',
        promptTokens: promptTokensOf(content),
        completionTokens: 3,
        usageSource: 'provider',
        providerCostUsdMicros: BigInt(0),
      });
      expect(await eventCount()).toBe(2);
    });

    it('gateway error after the reservation (no provider key) → 0-token provider_error_before_output', async () => {
      // The mock tenant's provider config is removed, so the key lookup fails
      // after the reservation: metered, and settle releases the reservation.
      await t.prisma.providerConfig.deleteMany({
        where: { tenantId: tenant.tenantId, provider: 'mock' },
      });
      const res = await post({
        model: MODEL,
        messages: [{ role: 'user', content: prompt() }],
      });
      expect(res.status).toBeGreaterThanOrEqual(400);

      const row = await eventFor(eventIdOf(res));
      expect(row).toMatchObject({
        outcome: 'provider_error_before_output',
        promptTokens: 0,
        completionTokens: 0,
        usageSource: 'none',
        requestedModel: MODEL,
      });
      expect(await eventCount()).toBe(1);
    });

    it('an unpriced model is refused with 422 before any provider call, and is not metered', async () => {
      // gpt-* routes to openai, which has no price on this tenant's card.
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
      await new Promise((r) => setTimeout(r, 300));
      expect(await eventCount()).toBe(0);
    });

    it('requests rejected by guards or validation are not metered', async () => {
      const unauth = await request(t.server)
        .post(ENDPOINT)
        .send({ model: MODEL, messages: [{ role: 'user', content: 'x' }] });
      expect(unauth.status).toBe(401);
      expect(eventIdOf(unauth)).toMatch(UUID_V4); // header is still there

      // Passes the guards, then fails the ValidationPipe (temperature > 2).
      // (Guards run before pipes; a body the guards cannot read at all,
      // e.g. a missing model, currently fails earlier with a 500.)
      const invalid = await post({
        model: MODEL,
        messages: [{ role: 'user', content: 'x' }],
        temperature: 5,
      });
      expect(invalid.status).toBe(400);

      // Bodies the guards cannot read never reach GatewayService either.
      const malformed = [
        { model: MODEL, messages: 'nope' },
        { messages: [{ role: 'user', content: 'x' }] },
      ];
      for (const body of malformed) {
        expect((await post(body)).status).toBeGreaterThanOrEqual(400);
      }

      await new Promise((r) => setTimeout(r, 300));
      await t.drainQueues();
      expect(await eventCount()).toBe(0);
    });
  });

  // ── 2–3. Defect 3 regression; header ↔ row ─────────────────────────────

  describe('client X-Request-Id is stored, trusted for nothing (defect 3)', () => {
    it('X-Request-Id: not-a-uuid → 200, metered, requests row keeps it as clientRequestId', async () => {
      const res = await post(
        {
          model: MODEL,
          messages: [{ role: 'user', content: prompt() }],
          max_tokens: 2,
        },
        { 'X-Request-Id': 'not-a-uuid' },
      );
      expect(res.status).toBe(200);
      expect(res.headers['x-request-id']).toBe('not-a-uuid'); // still echoed
      const eventId = eventIdOf(res);
      expect(eventId).toMatch(UUID_V4);

      const row = await eventFor(eventId);
      expect(row.clientRequestId).toBe('not-a-uuid');

      await waitFor(
        async () =>
          (await t.prisma.request.count({ where: { id: eventId } })) === 1,
      );
      const requestRow = await t.prisma.request.findUniqueOrThrow({
        where: { id: eventId },
      });
      expect(requestRow.clientRequestId).toBe('not-a-uuid');
    });

    it('two requests reusing one X-Request-Id → two usage events and two requests rows', async () => {
      const reused = randomUUID();
      const send = () =>
        post(
          {
            model: MODEL,
            messages: [{ role: 'user', content: prompt() }],
            max_tokens: 2,
          },
          { 'X-Request-Id': reused },
        );
      const a = await send();
      const b = await send();
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(eventIdOf(a)).not.toBe(eventIdOf(b));

      await eventFor(eventIdOf(a));
      await eventFor(eventIdOf(b));
      await waitFor(async () => (await t.prisma.request.count()) === 2);
      await t.drainQueues();

      expect(
        await t.prisma.usageEvent.count({ where: { clientRequestId: reused } }),
      ).toBe(2);
      expect(
        await t.prisma.request.count({ where: { clientRequestId: reused } }),
      ).toBe(2);
      expect(await t.prisma.request.count()).toBe(2);
    });

    it('X-Usage-Event-Id on the response is the usage_events and requests row id', async () => {
      const res = await postStream({
        model: MODEL,
        messages: [{ role: 'user', content: prompt() }],
        max_tokens: 2,
      });
      const id = eventIdOf(res);
      expect((await eventFor(id)).id).toBe(id);
      await waitFor(
        async () => (await t.prisma.request.count({ where: { id } })) === 1,
      );
    });
  });

  // ── 4–5. Replay and conflict ───────────────────────────────────────────

  describe('UsageRecorder.record() idempotency', () => {
    it('replaying the same event 3× → one row; inserted, duplicate, duplicate', async () => {
      const recorder = t.app.get(UsageRecorder);
      const event = makeEvent();

      const results = [
        await recorder.record(event),
        await recorder.record(event),
        await recorder.record(event),
      ];

      expect(results).toEqual(['inserted', 'duplicate', 'duplicate']);
      expect(await eventCount()).toBe(1);
      expect(await t.prisma.usageIngestConflict.count()).toBe(0);
    });

    it('same id with a different payload → original row kept + one conflict row', async () => {
      const recorder = t.app.get(UsageRecorder);
      const original = makeEvent({ completionTokens: 4 });
      const changed = { ...original, completionTokens: 400 };

      expect(await recorder.record(original)).toBe('inserted');
      expect(await recorder.record(changed)).toBe('conflict');
      // Replaying the same conflicting payload does not add another row.
      expect(await recorder.record(changed)).toBe('conflict');

      const row = await t.prisma.usageEvent.findUniqueOrThrow({
        where: { id: original.id },
      });
      expect(row.completionTokens).toBe(4);
      expect(row.payloadHash).toBe(usageEventPayloadHash(original));
      expect(await eventCount()).toBe(1);

      const conflicts = await t.prisma.usageIngestConflict.findMany();
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]).toMatchObject({
        usageEventId: original.id,
        tenantId: tenant.tenantId,
        existingPayloadHash: usageEventPayloadHash(original),
        incomingPayloadHash: usageEventPayloadHash(changed),
      });
      expect(conflicts[0].incomingPayload).toMatchObject({
        completionTokens: 400,
      });
    });
  });

  // ── 6. Transient DB failure → billing-settle retry ─────────────────────

  it('a transient DB failure on the inline insert lands the event via the billing-settle job', async () => {
    const repo = t.app.get(UsageEventsRepository);
    const insert = jest
      .spyOn(repo, 'insertIfAbsent')
      .mockRejectedValueOnce(new Error('simulated: connection reset'));

    const res = await post({
      model: MODEL,
      messages: [{ role: 'user', content: prompt() }],
      max_tokens: 3,
    });
    expect(res.status).toBe(200);

    const row = await eventFor(eventIdOf(res));
    expect(row.outcome).toBe('success');
    // First call threw inline; the settle job's call inserted.
    expect(insert.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(await eventCount()).toBe(1);
  });

  // ── 7. Concurrency ─────────────────────────────────────────────────────

  it('200 concurrent mixed stream / non-stream requests → 200 rows, 200 distinct ids', async () => {
    const { url } = await baseUrl();
    const N = 200;
    // All 200 requests are issued at once. The client keeps at most 100
    // sockets open because macOS caps the listen backlog at
    // kern.ipc.somaxconn = 128; 200 simultaneous connects get ECONNRESET.
    const agent = new http.Agent({ keepAlive: true, maxSockets: 100 });
    const responses = await Promise.all(
      Array.from({ length: N }, (_, i) => {
        const stream = i % 2 === 0;
        const req = request(url)
          .post(ENDPOINT)
          .agent(agent)
          .set('Authorization', `Bearer ${tenant.apiKey}`)
          .send({
            model: MODEL,
            messages: [{ role: 'user', content: prompt() }],
            max_tokens: 3,
            stream,
          });
        return stream ? req.buffer(true).parse(bufferText) : req;
      }),
    );
    agent.destroy();
    expect(responses.map((r) => r.status)).toEqual(Array(N).fill(200));
    const ids = new Set(responses.map(eventIdOf));
    expect(ids.size).toBe(N);

    await waitFor(async () => (await eventCount()) === N, 20_000);
    await t.drainQueues(20_000);
    expect(await eventCount()).toBe(N);
    const [{ distinct }] = await t.prisma.$queryRaw<
      Array<{ distinct: bigint }>
    >`SELECT count(DISTINCT id) AS distinct FROM usage_events`;
    expect(Number(distinct)).toBe(N);
    const stored = await t.prisma.usageEvent.findMany({ select: { id: true } });
    expect(new Set(stored.map((r) => r.id))).toEqual(ids);
  }, 60_000);

  // ── 8. Append-only ─────────────────────────────────────────────────────

  it('UPDATE and DELETE on usage_events are rejected by the trigger', async () => {
    const event = makeEvent();
    await t.app.get(UsageRecorder).record(event);

    await expect(
      t.prisma.$executeRawUnsafe(
        `UPDATE usage_events SET prompt_tokens = 0 WHERE id = '${event.id}'`,
      ),
    ).rejects.toThrow(/usage_events is append-only: UPDATE is not allowed/);
    await expect(
      t.prisma.$executeRawUnsafe(
        `DELETE FROM usage_events WHERE id = '${event.id}'`,
      ),
    ).rejects.toThrow(/usage_events is append-only: DELETE is not allowed/);

    const row = await t.prisma.usageEvent.findUniqueOrThrow({
      where: { id: event.id },
    });
    expect(row.promptTokens).toBe(event.promptTokens);
  });

  // ── 9. Clock skew ──────────────────────────────────────────────────────

  describe('clock skew (§4.5)', () => {
    it('occurred_at 1h in the future → clamped to received_at and flagged', async () => {
      const future = new Date(Date.now() + 60 * 60 * 1000);
      const event = makeEvent({
        occurredAt: future.toISOString(),
        completedAt: new Date(future.getTime() + 1000).toISOString(),
      });
      expect(await t.app.get(UsageRecorder).record(event)).toBe('inserted');

      const row = await t.prisma.usageEvent.findUniqueOrThrow({
        where: { id: event.id },
      });
      expect(row.clockSkewClamped).toBe(true);
      expect(row.occurredAt.getTime()).toBe(row.receivedAt.getTime());
      expect(row.completedAt.getTime()).toBe(row.receivedAt.getTime());
      // The hash is of the payload as sent, so a replay is still a duplicate.
      expect(row.payloadHash).toBe(usageEventPayloadHash(event));
      expect(await t.app.get(UsageRecorder).record(event)).toBe('duplicate');
    });

    it('occurred_at 2 days in the past → stored as is (late events keep their time)', async () => {
      const past = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      const event = makeEvent({
        occurredAt: past.toISOString(),
        completedAt: new Date(past.getTime() + 1000).toISOString(),
      });
      await t.app.get(UsageRecorder).record(event);

      const row = await t.prisma.usageEvent.findUniqueOrThrow({
        where: { id: event.id },
      });
      expect(row.clockSkewClamped).toBe(false);
      expect(row.occurredAt.toISOString()).toBe(past.toISOString());
    });

    it('occurred_at 1 min ahead (within tolerance) is not clamped', async () => {
      const ahead = new Date(Date.now() + 60 * 1000);
      const event = makeEvent({
        occurredAt: ahead.toISOString(),
        completedAt: ahead.toISOString(),
      });
      await t.app.get(UsageRecorder).record(event);
      const row = await t.prisma.usageEvent.findUniqueOrThrow({
        where: { id: event.id },
      });
      expect(row.clockSkewClamped).toBe(false);
      expect(row.occurredAt.toISOString()).toBe(ahead.toISOString());
    });
  });
});
