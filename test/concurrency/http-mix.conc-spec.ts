import * as http from 'http';
import { AddressInfo } from 'net';
import { Prisma } from '@prisma/client';
import { resetDb } from '../integration/helpers/db';
import { bootApp, TestApp } from '../integration/helpers/app';
import { flushRedis } from '../integration/helpers/redis';
import { seedMockTenant, SeededMockTenant } from '../integration/helpers/seed';
import { seedMockPricesAndDefaultCard } from '../integration/helpers/rate-card';
import { balances } from '../integration/helpers/ledger';
import { failingChecks, invariantsOf } from '../integration/helpers/invariants';
import { waitFor } from '../integration/helpers/wait';
import { parseCredits } from '../../src/modules/billing/credits.util';
import { ReservationSweeper } from '../../src/modules/billing/reservations/reservation-sweeper';
import { UsageRecorder } from '../../src/modules/billing/metering/usage-recorder.service';
import { usageEventPayloadHash } from '../../src/modules/billing/metering/usage-event-hash.util';
import {
  RecordResult,
  UsageEvent,
  UsageEventSource,
  UsageOutcome,
} from '../../src/modules/billing/metering/usage-event.types';
import { BalanceSampler, SamplerSummary } from './helpers/balance-sampler';
import { FireResult, fire, usageEventIdOf } from './helpers/http-client';
import { intBetween, mulberry32, shuffled } from './helpers/prng';
import { markdownTable, printBlock } from './helpers/report';

/**
 * Plan 6b §B (headline) and §C (replay, I9).
 *
 * Each run: a fresh tenant funded with F credits, 5 cache-warming calls,
 * then N requests (default 1,000) issued at once through the in-process HTTP
 * app over a keep-alive agent capped at 100 sockets (macOS caps the listen
 * backlog at kern.ipc.somaxconn = 128, so 1,000 simultaneous connects reset).
 * So: 1,000 issued at once, at most 100 in flight. The mix is drawn from a
 * PRNG seeded with the run number. A separate process samples the tenant's
 * available / reserved balances every few ms during the run.
 *
 * Money identity checked after each run (reserved must be 0):
 *   available_final = F − Σ_billable charges (total_ucr − w)
 * where w is the part of a charge written off at settle (the reservation's
 * written_off_ucr). That is, the customer paid exactly what was charged,
 * minus what the house absorbed on overruns. Also: revenue_usage = Σ total,
 * write_off = Σ w.
 */

const RUNS = Number(process.env.CONCURRENCY_RUNS ?? 20);
const N = Number(process.env.CONCURRENCY_REQUESTS ?? 1000);
const FUND_CREDITS = process.env.CONCURRENCY_FUND_CREDITS ?? '10';
const ENDPOINT = '/v1/chat/completions';
const MODEL = 'mock-small';
const UNPRICED_MODEL = 'mock-unpriced';
const WARM_PROMPTS = 5;
const MAX_SOCKETS = 100;

type Scenario =
  | 'success'
  | 'fail_before'
  | 'fail_after'
  | 'disconnect'
  | 'overrun'
  | 'cache_hit'
  | 'unpriced';

/** Share of each scenario in the mix (sums to 1). */
const MIX: Array<[Scenario, number]> = [
  ['success', 0.33],
  ['fail_before', 0.08],
  ['fail_after', 0.1],
  ['disconnect', 0.1],
  ['overrun', 0.14],
  ['cache_hit', 0.1],
  ['unpriced', 0.05],
];

interface Planned {
  index: number;
  scenario: Scenario;
  stream: boolean;
  body: Record<string, unknown>;
  /** fail_after N on a stream with N ≥ 1 → a midstream failure. */
  midstream: boolean;
}

interface Sent extends Planned {
  result: FireResult;
  eventId?: string;
}

interface RunStats {
  run: number;
  ok: number;
  r402: number;
  r422: number;
  r503: number;
  disconnects: number;
  overrunServed: number;
  overrunAboveReserve: number;
  writeOffUcr: bigint;
  durationMs: number;
  sampler: SamplerSummary;
  midstreamExpected: number;
  midstreamMetered: number;
  disconnectExpected: number;
  disconnectMetered: number;
  estimatedEvents: number;
  providerEvents: number;
  events: number;
}

function pick(rand: () => number): Scenario {
  let x = rand();
  for (const [scenario, weight] of MIX) {
    if (x < weight) return scenario;
    x -= weight;
  }
  return 'success';
}

function warmBody(run: number, k: number): Record<string, unknown> {
  return {
    model: MODEL,
    max_tokens: 6,
    messages: [{ role: 'user', content: `warm run ${run} prompt ${k}` }],
  };
}

function plan(run: number): Planned[] {
  const rand = mulberry32(run * 7919 + 17);
  const out: Planned[] = [];
  for (let i = 0; i < N; i += 1) {
    const scenario = pick(rand);
    const maxTokens = intBetween(rand, 4, 12);
    const slow = rand() < 0.4 ? intBetween(rand, 0, 200) : undefined;
    let stream = rand() < 0.5;
    let model = MODEL;
    const directives: string[] = [];
    let midstream = false;

    switch (scenario) {
      case 'success':
        break;
      case 'fail_before':
        directives.push('[[mock:fail_before]]');
        break;
      case 'fail_after': {
        stream = rand() < 0.8;
        const n = intBetween(rand, 1, 3);
        directives.push(`[[mock:fail_after=${n}]]`);
        midstream = stream;
        break;
      }
      case 'disconnect':
        stream = true;
        directives.push(`[[mock:slow=${intBetween(rand, 50, 200)}]]`);
        break;
      case 'overrun':
        directives.push(`[[mock:overrun=${intBetween(rand, 30, 80)}]]`);
        break;
      case 'cache_hit':
        out.push({
          index: i,
          scenario,
          stream: false,
          body: warmBody(run, intBetween(rand, 0, WARM_PROMPTS - 1)),
          midstream: false,
        });
        continue;
      case 'unpriced':
        model = UNPRICED_MODEL;
        break;
    }
    if (slow !== undefined && scenario !== 'disconnect') {
      directives.push(`[[mock:slow=${slow}]]`);
    }
    out.push({
      index: i,
      scenario,
      stream,
      midstream,
      body: {
        model,
        max_tokens: scenario === 'disconnect' ? 10 : maxTokens,
        stream,
        messages: [
          {
            role: 'user',
            content: `run ${run} req ${i} ${directives.join(' ')}`.trim(),
          },
        ],
      },
    });
  }
  return out;
}

function parseJson(body: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(body);
    return typeof v === 'object' && v !== null
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const CREDIT_STRING = /^\d+(\.\d{1,6})?$/;

/** Problems with one non-2xx response's shape (empty = well formed). */
function errorShapeProblems(s: Sent): string[] {
  const body = parseJson(s.result.body);
  const tag = `req ${s.index} (${s.scenario}) ${s.result.status}`;
  if (!body) return [`${tag}: body is not JSON`];
  if (typeof body['request_id'] !== 'string') return [`${tag}: no request_id`];
  switch (s.result.status) {
    case 402:
      if (body['error'] !== 'insufficient_credits')
        return [`${tag}: error=${String(body['error'])}`];
      if (
        typeof body['required_credits'] !== 'string' ||
        typeof body['available_credits'] !== 'string' ||
        !CREDIT_STRING.test(body['required_credits']) ||
        !CREDIT_STRING.test(body['available_credits'])
      )
        return [`${tag}: bad credit fields`];
      if (
        parseCredits(body['required_credits']) <=
        parseCredits(body['available_credits'])
      )
        return [`${tag}: 402 although required ≤ available`];
      return [];
    case 422:
      if (s.scenario !== 'unpriced') return [`${tag}: unexpected 422`];
      return body['error'] === 'model_not_priced'
        ? []
        : [`${tag}: error=${String(body['error'])}`];
    case 503: {
      // A provider failure before any output is the mock's documented
      // scenario response (fail_before; fail_after on a non-stream or with
      // nothing sent). Any other 5xx is a failure.
      const expected =
        s.scenario === 'fail_before' ||
        (s.scenario === 'fail_after' && !s.midstream);
      if (!expected) return [`${tag}: unexpected 5xx`];
      return body['code'] === 'provider_unavailable'
        ? []
        : [`${tag}: code=${String(body['code'])}`];
    }
    default:
      return [`${tag}: unexpected status`];
  }
}

/** The outcome a metered response must have produced. */
function expectedOutcome(s: Sent): UsageOutcome | null {
  const status = s.result.status;
  if (status === 402 || status === 422) return null;
  switch (s.scenario) {
    case 'cache_hit':
      return 'cache_hit';
    case 'fail_before':
      return 'provider_error_before_output';
    case 'fail_after':
      return s.midstream
        ? 'provider_error_midstream'
        : 'provider_error_before_output';
    case 'disconnect':
      return 'client_disconnected';
    default:
      return 'success';
  }
}

interface EventRow {
  id: string;
  outcome: UsageOutcome;
  usage_source: UsageEventSource;
}

describe('Headline concurrency run: 1,000 mixed requests × runs (slice 6b)', () => {
  let t: TestApp;
  let port: number;
  const stats: RunStats[] = [];
  const tenants: SeededMockTenant[] = [];

  beforeAll(async () => {
    t = await bootApp();
    await resetDb(t.prisma);
    await flushRedis(t.redis);
    await seedMockPricesAndDefaultCard(t.prisma);
    const server = t.server.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    if (stats.length > 0) printTotals(stats);
    await t.drainQueues(60_000);
    await t.close();
  });

  for (let run = 1; run <= RUNS; run += 1) {
    it(`run ${run}/${RUNS}: no unexpected 5xx, clean 402/422s, one event per metered request, invariants hold, no overspend, nothing held`, async () => {
      const problems: string[] = [];
      const fund = parseCredits(FUND_CREDITS);
      const tenant = await seedMockTenant(t.prisma, `conc-run-${run}`, {
        credits: FUND_CREDITS,
      });
      tenants.push(tenant);
      const agent = new http.Agent({
        keepAlive: true,
        maxSockets: MAX_SOCKETS,
      });
      const send = (body: Record<string, unknown>, abort = false) =>
        fire({
          agent,
          port,
          path: ENDPOINT,
          apiKey: tenant.apiKey,
          body,
          abortAfterFirstChunk: abort,
        });

      // Warm the response cache for this tenant.
      for (let k = 0; k < WARM_PROMPTS; k += 1) {
        const warm = await send(warmBody(run, k));
        if (warm.status !== 200) problems.push(`warm ${k}: ${warm.status}`);
      }
      await t.drainQueues(30_000);

      const planned = plan(run);
      const sampler = new BalanceSampler();
      await sampler.start(tenant.tenantId, process.env.DATABASE_URL ?? '');
      const t0 = Date.now();
      let sent: Sent[];
      try {
        const results = await Promise.all(
          planned.map((p) => send(p.body, p.scenario === 'disconnect')),
        );
        sent = planned.map((p, i) => ({
          ...p,
          result: results[i],
          eventId: usageEventIdOf(results[i]),
        }));
      } finally {
        agent.destroy();
      }
      const durationMs = Date.now() - t0;

      const metered = sent.filter(
        (s) => s.result.status !== 402 && s.result.status !== 422,
      );
      const expectedEvents = metered.length + WARM_PROMPTS;
      try {
        await waitFor(
          async () =>
            (await t.prisma.usageEvent.count({
              where: { tenantId: tenant.tenantId },
            })) >= expectedEvents,
          60_000,
          100,
        );
      } catch {
        problems.push('timed out waiting for usage events');
      }
      await t.drainQueues(60_000);
      const samplerSummary = await sampler.stop();
      await t.app.get(ReservationSweeper).sweepOnce();

      // ── Responses ───────────────────────────────────────────────────────
      for (const s of sent) {
        const status = s.result.status;
        if (s.result.error && !s.result.aborted) {
          problems.push(`req ${s.index}: transport error ${s.result.error}`);
          continue;
        }
        if (!s.eventId) problems.push(`req ${s.index}: no X-Usage-Event-Id`);
        if (status >= 200 && status < 300) {
          if (s.scenario === 'unpriced') {
            problems.push(`req ${s.index}: unpriced model was served`);
          }
          if (
            s.scenario === 'cache_hit' &&
            s.result.headers['x-cache-hit'] !== 'true'
          ) {
            problems.push(`req ${s.index}: cache scenario was not a hit`);
          }
          continue;
        }
        problems.push(...errorShapeProblems(s));
        if (status === 402 && s.scenario === 'cache_hit') {
          problems.push(`req ${s.index}: cache hit was refused with 402`);
        }
      }

      // ── One event per metered request, with the right outcome ───────────
      const events = await t.prisma.$queryRaw<EventRow[]>(Prisma.sql`
        SELECT id::text AS id, outcome, usage_source FROM usage_events
        WHERE tenant_id = ${tenant.tenantId}::uuid`);
      const byId = new Map(events.map((e) => [e.id, e]));
      if (events.length !== expectedEvents) {
        problems.push(`events: ${events.length}, expected ${expectedEvents}`);
      }
      const reservations = await t.prisma.reservation.findMany({
        where: { tenantId: tenant.tenantId },
      });
      const reservationByEvent = new Map(
        reservations.map((r) => [r.usageEventId, r]),
      );
      let midstreamExpected = 0;
      let midstreamMetered = 0;
      let disconnectExpected = 0;
      let disconnectMetered = 0;
      let estimatedEvents = 0;
      let providerEvents = 0;
      for (const s of sent) {
        const id = s.eventId;
        if (!id) continue;
        const want = expectedOutcome(s);
        const event = byId.get(id);
        if (want === null) {
          if (event)
            problems.push(`req ${s.index}: ${s.result.status} was metered`);
          if (reservationByEvent.has(id)) {
            problems.push(
              `req ${s.index}: ${s.result.status} left a reservation`,
            );
          }
          continue;
        }
        if (s.scenario === 'fail_after' && s.midstream) midstreamExpected += 1;
        if (s.scenario === 'disconnect') disconnectExpected += 1;
        if (!event) {
          problems.push(`req ${s.index} (${s.scenario}): no usage event`);
          continue;
        }
        if (event.outcome !== want) {
          problems.push(
            `req ${s.index} (${s.scenario}): outcome ${event.outcome}, expected ${want}`,
          );
          continue;
        }
        if (want === 'provider_error_midstream') midstreamMetered += 1;
        if (want === 'client_disconnected') disconnectMetered += 1;
        if (
          want === 'provider_error_midstream' ||
          want === 'client_disconnected'
        ) {
          if (event.usage_source === 'estimated') estimatedEvents += 1;
          else if (event.usage_source === 'provider') providerEvents += 1;
        }
        const reservation = reservationByEvent.get(id);
        if (s.scenario === 'cache_hit') {
          if (reservation) problems.push(`req ${s.index}: cache hit reserved`);
        } else if (!reservation) {
          problems.push(`req ${s.index} (${s.scenario}): no reservation`);
        }
      }

      // ── Money ───────────────────────────────────────────────────────────
      const held = reservations.filter((r) => r.status === 'held').length;
      const heldNow = await t.prisma.reservation.count({
        where: { tenantId: tenant.tenantId, status: 'held' },
      });
      if (heldNow !== 0)
        problems.push(
          `held reservations after sweep: ${heldNow} (${held} before)`,
        );

      const scenarioByEvent = new Map(
        sent.filter((s) => s.eventId).map((s) => [s.eventId as string, s]),
      );
      let writeOffUcr = 0n;
      for (const r of await t.prisma.reservation.findMany({
        where: { tenantId: tenant.tenantId, writtenOffUcr: { gt: 0n } },
      })) {
        writeOffUcr += r.writtenOffUcr;
        const s = scenarioByEvent.get(r.usageEventId);
        if (s?.scenario !== 'overrun') {
          problems.push(
            `write-off ${r.writtenOffUcr} on a ${s?.scenario ?? 'unknown'} request`,
          );
        }
      }
      const [{ billable, above }] = await t.prisma.$queryRaw<
        Array<{ billable: bigint; above: bigint }>
      >(Prisma.sql`
        SELECT COALESCE(sum(c.total_ucr) FILTER (WHERE c.billable), 0)::bigint AS billable,
               count(*) FILTER (WHERE c.total_ucr > r.amount_ucr)::bigint AS above
        FROM usage_charges c
        LEFT JOIN reservations r ON r.usage_event_id = c.usage_event_id
        WHERE c.tenant_id = ${tenant.tenantId}::uuid`);
      const bal = await balances(t.prisma, tenant.tenantId);
      if (bal.customer_reserved !== 0n) {
        problems.push(`reserved = ${bal.customer_reserved}`);
      }
      if (bal.customer_available !== fund - (billable - writeOffUcr)) {
        problems.push(
          `available ${bal.customer_available} ≠ F ${fund} − (charges ${billable} − written off ${writeOffUcr})`,
        );
      }
      if (bal.customer_available < 0n) problems.push('available < 0');
      if (bal.revenue_usage !== billable) {
        problems.push(`revenue ${bal.revenue_usage} ≠ charges ${billable}`);
      }
      if (bal.write_off !== writeOffUcr) {
        problems.push(
          `write_off ${bal.write_off} ≠ Σ written off ${writeOffUcr}`,
        );
      }
      if (samplerSummary.violations.length > 0) {
        problems.push(
          `overspend samples: ${samplerSummary.violations.join(', ')}`,
        );
      }
      if (samplerSummary.samples < 10) {
        problems.push(`only ${samplerSummary.samples} balance samples`);
      }

      const failing = await failingChecks(t, { sweepGraceSeconds: 0 });
      if (failing.length > 0) {
        problems.push(
          `invariants: ${JSON.stringify(failing, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)).slice(0, 2000)}`,
        );
      }

      const count = (status: number) =>
        sent.filter((s) => s.result.status === status).length;
      const row: RunStats = {
        run,
        ok: sent.filter((s) => s.result.status >= 200 && s.result.status < 300)
          .length,
        r402: count(402),
        r422: count(422),
        r503: count(503),
        disconnects: sent.filter((s) => s.result.aborted).length,
        overrunServed: sent.filter(
          (s) => s.scenario === 'overrun' && s.result.status === 200,
        ).length,
        overrunAboveReserve: Number(above),
        writeOffUcr,
        durationMs,
        sampler: samplerSummary,
        midstreamExpected,
        midstreamMetered,
        disconnectExpected,
        disconnectMetered,
        estimatedEvents,
        providerEvents,
        events: events.length,
      };
      // The wallet must bind: some requests refused, some served.
      if (row.r402 === 0 || row.ok === 0) {
        problems.push(`wallet did not bind: ok ${row.ok}, 402 ${row.r402}`);
      }
      stats.push(row);
      process.stdout.write(
        `run ${run}: ok ${row.ok} · 402 ${row.r402} · 422 ${row.r422} · 503 ${row.r503} · disconnects ${row.disconnects} · overruns ${row.overrunServed} (A>R ${row.overrunAboveReserve}) · write-off ${row.writeOffUcr} µcr · ${durationMs} ms · samples ${samplerSummary.samples} (p99 gap ${samplerSummary.p99GapMs.toFixed(1)} ms, max ${samplerSummary.maxGapMs.toFixed(1)} ms) · problems ${problems.length}\n`,
      );
      expect(problems.slice(0, 50)).toEqual([]);
    });
  }

  // ── C. Replay (I9) ───────────────────────────────────────────────────────

  it('replay: every usage event of run 1, 3× in shuffled order, 50 at a time → all duplicate, books unchanged', async () => {
    const tenant = tenants[0];
    expect(tenant).toBeDefined();
    const rows = await t.prisma.$queryRaw<
      Array<{
        id: string;
        tenant_id: string;
        api_key_id: string;
        client_request_id: string | null;
        provider: string;
        model: string;
        requested_model: string;
        stream: boolean;
        cache_hit: boolean;
        outcome: UsageOutcome;
        prompt_tokens: number;
        completion_tokens: number;
        usage_source: UsageEventSource;
        occurred_at: Date;
        completed_at: Date;
        provider_cost_usd_micros: bigint;
        payload_hash: string;
      }>
    >(Prisma.sql`
      SELECT id::text AS id, tenant_id::text AS tenant_id,
             api_key_id::text AS api_key_id, client_request_id, provider, model,
             requested_model, stream, cache_hit, outcome, prompt_tokens,
             completion_tokens, usage_source, occurred_at, completed_at,
             provider_cost_usd_micros, payload_hash
      FROM usage_events WHERE tenant_id = ${tenant.tenantId}::uuid`);
    expect(rows.length).toBeGreaterThan(100);
    const events: UsageEvent[] = rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      apiKeyId: r.api_key_id,
      clientRequestId: r.client_request_id,
      provider: r.provider,
      model: r.model,
      requestedModel: r.requested_model,
      stream: r.stream,
      cacheHit: r.cache_hit,
      outcome: r.outcome,
      promptTokens: r.prompt_tokens,
      completionTokens: r.completion_tokens,
      usageSource: r.usage_source,
      occurredAt: r.occurred_at.toISOString(),
      completedAt: r.completed_at.toISOString(),
      providerCostUsdMicros: Number(r.provider_cost_usd_micros),
    }));
    // The rebuilt payloads are byte-identical to what was first recorded.
    const mismatched = rows.filter(
      (r, i) => usageEventPayloadHash(events[i]) !== r.payload_hash,
    );
    expect(mismatched.map((r) => r.id)).toEqual([]);

    const inv = invariantsOf(t);
    const before = await inv.snapshot();
    const conflictsBefore = await t.prisma.usageIngestConflict.count();
    const replay = shuffled(mulberry32(9_009), [
      ...events,
      ...events,
      ...events,
    ]);
    const recorder = t.app.get(UsageRecorder);
    const results: RecordResult[] = [];
    const t0 = Date.now();
    for (let i = 0; i < replay.length; i += 50) {
      results.push(
        ...(await Promise.all(
          replay.slice(i, i + 50).map((e) => recorder.record(e)),
        )),
      );
    }
    const replayMs = Date.now() - t0;
    const after = await inv.snapshot();

    const tally = results.reduce<Record<string, number>>((acc, r) => {
      acc[r] = (acc[r] ?? 0) + 1;
      return acc;
    }, {});
    printBlock(
      'Replay (I9)',
      markdownTable(
        [
          'events',
          'replayed',
          'duplicate',
          'inserted',
          'conflict',
          'ms',
          'snapshot before',
          'snapshot after',
        ],
        [
          [
            events.length,
            results.length,
            tally['duplicate'] ?? 0,
            tally['inserted'] ?? 0,
            tally['conflict'] ?? 0,
            replayMs,
            before.hash.slice(0, 16),
            after.hash.slice(0, 16),
          ],
        ],
      ),
    );
    expect(tally).toEqual({ duplicate: events.length * 3 });
    expect(after).toEqual(before);
    expect(await t.prisma.usageIngestConflict.count()).toBe(conflictsBefore);
    expect(await failingChecks(t, { sweepGraceSeconds: 0 })).toEqual([]);
  });
});

function printTotals(stats: RunStats[]): void {
  const rows = stats.map((s) => [
    s.run,
    s.ok,
    s.r402,
    s.r422,
    s.r503,
    s.disconnects,
    `${s.overrunServed} (${s.overrunAboveReserve})`,
    s.writeOffUcr,
    s.durationMs,
    s.sampler.samples,
    s.sampler.p99GapMs.toFixed(1),
    s.sampler.maxGapMs.toFixed(1),
  ]);
  const sum = (f: (s: RunStats) => number) =>
    stats.reduce((acc, s) => acc + f(s), 0);
  rows.push([
    'total',
    sum((s) => s.ok),
    sum((s) => s.r402),
    sum((s) => s.r422),
    sum((s) => s.r503),
    sum((s) => s.disconnects),
    `${sum((s) => s.overrunServed)} (${sum((s) => s.overrunAboveReserve)})`,
    stats.reduce((acc, s) => acc + s.writeOffUcr, 0n),
    sum((s) => s.durationMs),
    sum((s) => s.sampler.samples),
    Math.max(...stats.map((s) => s.sampler.p99GapMs)).toFixed(1),
    Math.max(...stats.map((s) => s.sampler.maxGapMs)).toFixed(1),
  ]);
  printBlock(
    `HTTP runs: ${stats.length} × ${N} requests (issued at once, ≤ ${MAX_SOCKETS} in flight), F = ${FUND_CREDITS} credits`,
    markdownTable(
      [
        'run',
        'ok',
        '402',
        '422',
        '503 (expected)',
        'disconnects',
        'overruns (A>R)',
        'write-off µcr',
        'ms',
        'samples',
        'p99 gap ms',
        'max gap ms',
      ],
      rows,
    ),
  );
  printBlock(
    'Stream failure metering coverage',
    markdownTable(
      ['kind', 'expected', 'metered', 'coverage', 'estimated', 'provider'],
      [
        [
          'midstream failure',
          sum((s) => s.midstreamExpected),
          sum((s) => s.midstreamMetered),
          pct(
            sum((s) => s.midstreamMetered),
            sum((s) => s.midstreamExpected),
          ),
          '',
          '',
        ],
        [
          'client disconnect',
          sum((s) => s.disconnectExpected),
          sum((s) => s.disconnectMetered),
          pct(
            sum((s) => s.disconnectMetered),
            sum((s) => s.disconnectExpected),
          ),
          '',
          '',
        ],
        [
          'both',
          sum((s) => s.midstreamExpected + s.disconnectExpected),
          sum((s) => s.midstreamMetered + s.disconnectMetered),
          pct(
            sum((s) => s.midstreamMetered + s.disconnectMetered),
            sum((s) => s.midstreamExpected + s.disconnectExpected),
          ),
          sum((s) => s.estimatedEvents),
          sum((s) => s.providerEvents),
        ],
      ],
    ),
  );
}

function pct(n: number, d: number): string {
  return d === 0 ? 'n/a' : `${((100 * n) / d).toFixed(1)}%`;
}
