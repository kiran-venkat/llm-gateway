import { randomUUID } from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';
import { Job } from 'bull';
import * as request from 'supertest';
import { AdapterRegistry } from '../../src/modules/providers/registry/adapter.registry';
import { MockAdapter } from '../../src/modules/providers/adapters/mock/mock.adapter';
import { CostCalculatorService } from '../../src/modules/usage/cost-calculator.service';
import { UsageJob, UsageJobData } from '../../src/modules/usage/jobs/usage.job';
import { resetDb } from './helpers/db';
import { bootApp, TestApp } from './helpers/app';
import { flushRedis } from './helpers/redis';
import { seedMockTenant, SeededMockTenant } from './helpers/seed';
import { seedDefaultRateCard } from '../../scripts/seed-rate-card';
import { bufferText, deltaContents, parseSse } from './helpers/sse';
import { waitFor } from './helpers/wait';

const ENDPOINT = '/v1/chat/completions';
const MODEL = 'mock-small';

/**
 * Slice 2a: every gateway call, including failed and abandoned streams,
 * produces one correctly-tokenised `requests` row with the right status, and
 * the UsageJob is idempotent. Mock provider only.
 */
describe('Token capture and failure metering (slice 2a)', () => {
  let t: TestApp;
  let tenant: SeededMockTenant;
  let mock: MockAdapter;
  let seq = 0;

  /** Unique prompt per call so the response cache can never mask a scenario. */
  function prompt(directives = ''): string {
    seq += 1;
    return `capture ${seq} ${Date.now()} ${directives}`.trim();
  }

  /** The mock's prompt-token count: ceil(chars / 4) with directives stripped. */
  function promptTokensOf(content: string): number {
    return Math.ceil(
      content.replace(/\[\[mock:[^\]]*\]\]/g, '').trim().length / 4,
    );
  }

  function post(body: Record<string, unknown>, requestId = randomUUID()) {
    return request(t.server)
      .post(ENDPOINT)
      .set('Authorization', `Bearer ${tenant.apiKey}`)
      .set('X-Request-Id', requestId)
      .send(body);
  }

  async function postStream(body: Record<string, unknown>) {
    const requestId = randomUUID();
    const res = await post({ ...body, stream: true }, requestId)
      .buffer(true)
      .parse(bufferText);
    return {
      res,
      requestId: usageEventIdOf(res),
      events: parseSse(res.body as string),
    };
  }

  /** requests.id is the server-generated X-Usage-Event-Id (slice 3). */
  function usageEventIdOf(res: { headers: Record<string, unknown> }): string {
    const id = res.headers['x-usage-event-id'];
    if (typeof id !== 'string') throw new Error('no X-Usage-Event-Id');
    return id;
  }

  async function rowFor(requestId: string) {
    await waitFor(
      async () =>
        (await t.prisma.request.count({ where: { id: requestId } })) === 1,
    );
    // Let any (wrong) extra job run before callers count rows.
    await t.drainQueues();
    return t.prisma.request.findUniqueOrThrow({ where: { id: requestId } });
  }

  /** Give mock-small a price so costUsd can be asserted > 0. */
  async function seedMockPricing(): Promise<void> {
    await t.prisma.modelPricing.create({
      data: {
        provider: 'mock',
        model: MODEL,
        inputCostPer1kTokens: 0.001,
        outputCostPer1kTokens: 0.002,
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    await t.app.get(CostCalculatorService).refreshPricing();
    await seedDefaultRateCard(t.prisma, { markupBps: 2000 });
  }

  beforeAll(async () => {
    t = await bootApp();
    mock = t.app.get(AdapterRegistry).get('mock') as MockAdapter;
  });

  afterAll(async () => {
    await t.drainQueues();
    await t.close();
  });

  beforeEach(async () => {
    await t.drainQueues();
    await resetDb(t.prisma);
    await flushRedis(t.redis);
    tenant = await seedMockTenant(t.prisma);
    await seedMockPricing();
  });

  // 1 ────────────────────────────────────────────────────────────────────────
  it('streamed success records the exact provider-reported tokens', async () => {
    const content = prompt();
    const { res, requestId } = await postStream({
      model: MODEL,
      messages: [{ role: 'user', content }],
      max_tokens: 6,
    });
    expect(res.status).toBe(200);

    const row = await rowFor(requestId);
    expect(row).toMatchObject({
      status: 'success',
      stream: true,
      promptTokens: promptTokensOf(content),
      completionTokens: 6,
      totalTokens: promptTokensOf(content) + 6,
      errorCode: null,
    });
    expect(Number(row.costUsd)).toBeGreaterThan(0);
    expect(await t.prisma.request.count()).toBe(1);
  });

  // 2 ────────────────────────────────────────────────────────────────────────
  it('[[mock:fail_after=3]] streamed → 3 chunks + error + [DONE]; error_midstream row with estimated completion', async () => {
    const content = prompt('[[mock:fail_after=3]]');
    const { res, requestId, events } = await postStream({
      model: MODEL,
      messages: [{ role: 'user', content }],
      max_tokens: 10,
    });

    expect(res.status).toBe(200);
    expect(deltaContents(events)).toEqual(['tok1 ', 'tok2 ', 'tok3 ']);
    expect(events.slice(3)).toEqual([{ error: true }, '[DONE]']);

    const row = await rowFor(requestId);
    expect(row).toMatchObject({
      status: 'error_midstream',
      stream: true,
      promptTokens: promptTokensOf(content),
      // 'tok1 tok2 tok3 ' = 15 chars delivered → ceil(15 / 4)
      completionTokens: 4,
      errorCode: 'provider_unavailable',
    });
    expect(Number(row.costUsd)).toBeGreaterThan(0);
  });

  // 3 ────────────────────────────────────────────────────────────────────────
  it('[[mock:fail_before]] streamed → HTTP 503 JSON (no SSE) and exactly one error row', async () => {
    const content = prompt('[[mock:fail_before]]');
    const requestId = randomUUID();
    const res = await post(
      { model: MODEL, messages: [{ role: 'user', content }], stream: true },
      requestId,
    );

    expect(res.status).toBe(503);
    expect(String(res.headers['content-type'])).toMatch(/application\/json/);
    expect(res.body).toMatchObject({
      code: 'provider_unavailable',
      request_id: requestId,
    });

    const row = await rowFor(usageEventIdOf(res));
    expect(row).toMatchObject({
      status: 'error',
      stream: true,
      promptTokens: promptTokensOf(content),
      completionTokens: 0,
      errorCode: 'provider_unavailable',
    });
    // Pre-output failures keep their tokens but cost 0 (not billed upstream).
    expect(Number(row.costUsd)).toBe(0);
    expect(await t.prisma.request.count()).toBe(1);
  });

  // 4 ────────────────────────────────────────────────────────────────────────
  it('[[mock:fail_before]] non-stream → 503 and exactly one error row', async () => {
    const content = prompt('[[mock:fail_before]]');
    const requestId = randomUUID();
    const res = await post(
      { model: MODEL, messages: [{ role: 'user', content }] },
      requestId,
    );
    expect(res.status).toBe(503);
    expect(res.body.request_id).toBe(requestId);

    const row = await rowFor(usageEventIdOf(res));
    expect(row).toMatchObject({
      status: 'error',
      stream: false,
      promptTokens: promptTokensOf(content),
      completionTokens: 0,
      errorCode: 'provider_unavailable',
    });
    // Pre-output failures keep their tokens but cost 0 (not billed upstream).
    expect(Number(row.costUsd)).toBe(0);
    expect(await t.prisma.request.count()).toBe(1);
  });

  it('[[mock:retryable_once]] non-stream → 200 and exactly ONE row despite the retry', async () => {
    const requestId = randomUUID();
    const res = await post(
      {
        model: MODEL,
        messages: [
          { role: 'user', content: prompt('[[mock:retryable_once]]') },
        ],
        max_tokens: 2,
      },
      requestId,
    );
    expect(res.status).toBe(200);

    const row = await rowFor(usageEventIdOf(res));
    expect(row).toMatchObject({ status: 'success', completionTokens: 2 });
    expect(await t.prisma.request.count()).toBe(1);
  });

  // 5 ────────────────────────────────────────────────────────────────────────
  it('client disconnect mid-stream aborts the mock and records client_disconnected', async () => {
    const maxTokens = 1000;
    const server = t.server.listening ? t.server : t.server.listen(0);
    await new Promise<void>((resolve) =>
      server.listening ? resolve() : server.once('listening', () => resolve()),
    );
    const { port } = server.address() as AddressInfo;
    const requestId = randomUUID();
    const abortsBefore = mock.abortObservations.length;
    const body = JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: prompt('[[mock:slow=200]]') }],
      max_tokens: maxTokens,
      stream: true,
    });

    // Read until 2 content chunks have arrived, then drop the connection.
    let usageEventId = '';
    const status = await new Promise<number>((resolve, reject) => {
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
            'X-Request-Id': requestId,
          },
        },
        (res) => {
          usageEventId = String(res.headers['x-usage-event-id']);
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            text += chunk;
            if ((text.match(/"content":"tok/g) ?? []).length >= 2) {
              req.destroy();
              resolve(res.statusCode ?? 0);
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
    expect(status).toBe(200);

    const row = await rowFor(usageEventId);
    expect(row.status).toBe('client_disconnected');
    expect(row.stream).toBe(true);
    expect(row.completionTokens).toBeGreaterThan(0);
    expect(row.completionTokens).toBeLessThan(maxTokens);

    // The mock saw signal.aborted and stopped generating.
    expect(mock.abortObservations.length).toBe(abortsBefore + 1);
    const observed = mock.abortObservations[mock.abortObservations.length - 1];
    expect(observed.completionTokensPlanned).toBe(maxTokens);
    expect(observed.chunksYielded).toBeLessThanOrEqual(3);

    // Generation really stopped: nothing more is observed after a while.
    await new Promise((r) => setTimeout(r, 500));
    expect(mock.abortObservations.length).toBe(abortsBefore + 1);
    expect(await t.prisma.request.count()).toBe(1);
  });

  // 6 ────────────────────────────────────────────────────────────────────────
  it('replaying the same UsageJob 3× leaves one request, one span and unchanged usage_daily', async () => {
    const usageJob = t.app.get(UsageJob);
    const data: UsageJobData = {
      usageEventId: randomUUID(),
      tenantId: tenant.tenantId,
      apiKeyId: tenant.apiKeyId,
      provider: 'mock',
      model: MODEL,
      requestedModel: MODEL,
      status: 'error_midstream',
      cacheHit: false,
      promptTokens: 12,
      completionTokens: 4,
      costUsd: 0,
      latencyMs: 250,
      ttfbMs: 20,
      stream: true,
      errorCode: 'provider_unavailable',
      createdAt: new Date().toISOString(),
      sessionId: randomUUID(),
    };
    const job = { data } as Job<UsageJobData>;
    const daily = () =>
      t.prisma.usageDaily.findMany({
        where: { tenantId: tenant.tenantId },
        select: {
          totalRequests: true,
          successfulRequests: true,
          errorRequests: true,
          cachedRequests: true,
          totalTokens: true,
          promptTokens: true,
          completionTokens: true,
          totalCostUsd: true,
          avgLatencyMs: true,
        },
      });

    await usageJob.process(job);
    const afterFirst = await daily();
    await usageJob.process(job);
    await usageJob.process(job);

    expect(
      await t.prisma.request.count({ where: { id: data.usageEventId } }),
    ).toBe(1);
    expect(
      await t.prisma.requestSpan.count({
        where: { requestId: data.usageEventId },
      }),
    ).toBe(1);
    expect(await daily()).toEqual(afterFirst);
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]).toMatchObject({
      totalRequests: 1,
      successfulRequests: 0,
      errorRequests: 1, // error_midstream counts as an error
      totalTokens: BigInt(16),
    });
    expect(Number(afterFirst[0].totalCostUsd)).toBeGreaterThan(0);
  });

  it('usage_daily counts client_disconnected only in totalRequests', async () => {
    const usageJob = t.app.get(UsageJob);
    await usageJob.process({
      data: {
        usageEventId: randomUUID(),
        tenantId: tenant.tenantId,
        apiKeyId: tenant.apiKeyId,
        provider: 'mock',
        model: MODEL,
        requestedModel: MODEL,
        status: 'client_disconnected',
        cacheHit: false,
        promptTokens: 5,
        completionTokens: 2,
        costUsd: 0,
        latencyMs: 100,
        stream: true,
        createdAt: new Date().toISOString(),
        sessionId: randomUUID(),
      },
    } as Job<UsageJobData>);

    const [row] = await t.prisma.usageDaily.findMany({
      where: { tenantId: tenant.tenantId },
    });
    expect(row).toMatchObject({
      totalRequests: 1,
      successfulRequests: 0,
      errorRequests: 0,
      cachedRequests: 0,
    });
  });

  // 7 ────────────────────────────────────────────────────────────────────────
  it('[[mock:no_usage]] streamed → success row with estimated tokens', async () => {
    const content = prompt('[[mock:no_usage]]');
    const { res, requestId, events } = await postStream({
      model: MODEL,
      messages: [{ role: 'user', content }],
      max_tokens: 3,
    });
    expect(res.status).toBe(200);
    expect(deltaContents(events)).toHaveLength(3);

    const row = await rowFor(requestId);
    expect(row).toMatchObject({
      status: 'success',
      promptTokens: promptTokensOf(content), // adapter.estimateTokens
      // 'tok1 tok2 tok3 ' = 15 chars → ceil(15 / 4) = 4 (the provider would say 3)
      completionTokens: 4,
    });
  });
});
