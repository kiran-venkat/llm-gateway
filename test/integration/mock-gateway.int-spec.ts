import * as request from 'supertest';
import { resetDb } from './helpers/db';
import { bootApp, TestApp } from './helpers/app';
import { flushRedis } from './helpers/redis';
import { seedMockTenant, SeededMockTenant } from './helpers/seed';
import { seedMockPricesAndDefaultCard } from './helpers/rate-card';
import { bufferText, deltaContents, parseSse, SseEvent } from './helpers/sse';
import { waitFor } from './helpers/wait';

const ENDPOINT = '/v1/chat/completions';

describe('POST /v1/chat/completions with the mock provider', () => {
  let t: TestApp;
  let tenant: SeededMockTenant;
  let seq = 0;

  /** Unique prompt per call so the response cache can never mask a scenario. */
  function prompt(directives = ''): string {
    seq += 1;
    return `case ${seq} ${Date.now()} ${directives}`.trim();
  }

  function post(body: Record<string, unknown>) {
    return request(t.server)
      .post(ENDPOINT)
      .set('Authorization', `Bearer ${tenant.apiKey}`)
      .send(body);
  }

  async function postStream(
    body: Record<string, unknown>,
  ): Promise<{ status: number; events: SseEvent[]; contentType: string }> {
    const res = await post({ ...body, stream: true })
      .buffer(true)
      .parse(bufferText);
    return {
      status: res.status,
      events: parseSse(res.body as string),
      contentType: String(res.headers['content-type']),
    };
  }

  beforeAll(async () => {
    t = await bootApp();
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
    await seedMockPricesAndDefaultCard(t.prisma);
  });

  // ── non-stream ──────────────────────────────────────────────────────────

  it('non-stream success returns OpenAI-shaped body with deterministic usage', async () => {
    const content = prompt();
    const res = await post({
      model: 'mock-small',
      messages: [{ role: 'user', content }],
      max_tokens: 5,
    });

    expect(res.status).toBe(200);
    expect(res.headers['x-gateway-provider']).toBe('mock');
    expect(res.headers['x-gateway-model']).toBe('mock-small');
    expect(res.body).toMatchObject({
      object: 'chat.completion',
      model: 'mock-small',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'tok1 tok2 tok3 tok4 tok5' },
        },
      ],
      usage: {
        prompt_tokens: Math.ceil(content.length / 4),
        completion_tokens: 5,
        total_tokens: Math.ceil(content.length / 4) + 5,
      },
    });
  });

  it('the async UsageJob writes a requests row to the test DB', async () => {
    const res = await post({
      model: 'mock-large',
      messages: [{ role: 'user', content: prompt() }],
      max_tokens: 4,
    });
    expect(res.status).toBe(200);
    // requests.id is the server-generated usage event id (billing slice 3).
    const usageEventId = res.headers['x-usage-event-id'] as string;

    await waitFor(async () => (await t.prisma.request.count()) === 1);
    const row = await t.prisma.request.findUniqueOrThrow({
      where: { id: usageEventId },
    });
    expect(row).toMatchObject({
      tenantId: tenant.tenantId,
      apiKeyId: tenant.apiKeyId,
      provider: 'mock',
      model: 'mock-large',
      status: 'success',
      completionTokens: 4,
      stream: false,
    });
  });

  it('[[mock:fail_before]] non-stream → 503 structured error body', async () => {
    const res = await post({
      model: 'mock-small',
      messages: [{ role: 'user', content: prompt('[[mock:fail_before]]') }],
    });

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      code: 'provider_unavailable',
      retryable: false,
      request_id: res.headers['x-request-id'],
      path: ENDPOINT,
    });
    expect(typeof res.body.message).toBe('string');
  });

  it('[[mock:fail_after=3]] non-stream → 503', async () => {
    const res = await post({
      model: 'mock-small',
      messages: [{ role: 'user', content: prompt('[[mock:fail_after=3]]') }],
    });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('provider_unavailable');
  });

  it('[[mock:retryable_once]] non-stream → 200 via the gateway single retry', async () => {
    const res = await post({
      model: 'mock-small',
      messages: [{ role: 'user', content: prompt('[[mock:retryable_once]]') }],
      max_tokens: 2,
    });
    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe('tok1 tok2');
  });

  it('[[mock:slow=MS]] non-stream waits once before returning', async () => {
    const start = Date.now();
    const res = await post({
      model: 'mock-small',
      messages: [{ role: 'user', content: prompt('[[mock:slow=150]]') }],
      max_tokens: 1,
    });
    expect(res.status).toBe(200);
    expect(Date.now() - start).toBeGreaterThanOrEqual(150);
  });

  it('directives are stripped before prompt tokens are counted', async () => {
    const content = prompt();
    const res = await post({
      model: 'mock-small',
      messages: [{ role: 'user', content: `${content} [[mock:no_usage]]` }],
      max_tokens: 1,
    });
    expect(res.body.usage.prompt_tokens).toBe(Math.ceil(content.length / 4));
  });

  // ── stream ──────────────────────────────────────────────────────────────

  it('stream success: one SSE chunk per token, then [DONE]', async () => {
    const maxTokens = 7;
    const { status, events, contentType } = await postStream({
      model: 'mock-small',
      messages: [{ role: 'user', content: prompt() }],
      max_tokens: maxTokens,
    });

    expect(status).toBe(200);
    expect(contentType).toMatch(/text\/event-stream/);
    expect(events).toHaveLength(maxTokens + 1);
    expect(deltaContents(events)).toEqual(
      Array.from({ length: maxTokens }, (_, i) => `tok${i + 1} `),
    );
    expect(events[events.length - 1]).toBe('[DONE]');
    expect(events).not.toContainEqual({ error: true });
  });

  it('[[mock:fail_after=3]] stream: 3 content chunks, {"error":true}, [DONE]', async () => {
    const { status, events } = await postStream({
      model: 'mock-small',
      messages: [{ role: 'user', content: prompt('[[mock:fail_after=3]]') }],
      max_tokens: 10,
    });

    expect(status).toBe(200);
    expect(events).toHaveLength(5);
    expect(deltaContents(events.slice(0, 3))).toEqual([
      'tok1 ',
      'tok2 ',
      'tok3 ',
    ]);
    expect(events[3]).toEqual({ error: true });
    expect(events[4]).toBe('[DONE]');
  });

  it('[[mock:fail_before]] stream → real 503 JSON error, no SSE', async () => {
    const res = await post({
      model: 'mock-small',
      messages: [{ role: 'user', content: prompt('[[mock:fail_before]]') }],
      stream: true,
    });
    // StreamService defers flushHeaders() until the first chunk, so a failure
    // before any output still gets a real HTTP status.
    expect(res.status).toBe(503);
    expect(String(res.headers['content-type'])).toMatch(/application\/json/);
    expect(res.body).toMatchObject({
      code: 'provider_unavailable',
      request_id: res.headers['x-request-id'],
    });
  });

  it('[[mock:slow=MS]] stream waits between chunks', async () => {
    const start = Date.now();
    const { events } = await postStream({
      model: 'mock-small',
      messages: [{ role: 'user', content: prompt('[[mock:slow=50]]') }],
      max_tokens: 4,
    });
    expect(deltaContents(events)).toHaveLength(4);
    expect(Date.now() - start).toBeGreaterThanOrEqual(150); // 3 gaps × 50ms
  });

  it('[[mock:no_usage]] stream still delivers every chunk and [DONE]', async () => {
    const { events } = await postStream({
      model: 'mock-small',
      messages: [{ role: 'user', content: prompt('[[mock:no_usage]]') }],
      max_tokens: 3,
    });
    expect(deltaContents(events)).toHaveLength(3);
    expect(events[events.length - 1]).toBe('[DONE]');
  });

  it('[[mock:retryable_once]] has no effect on the stream path', async () => {
    const { events } = await postStream({
      model: 'mock-small',
      messages: [{ role: 'user', content: prompt('[[mock:retryable_once]]') }],
      max_tokens: 2,
    });
    expect(deltaContents(events)).toEqual(['tok1 ', 'tok2 ']);
  });
});
