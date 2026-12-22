import { randomUUID } from 'crypto';
import { resetDb } from '../integration/helpers/db';
import { bootApp, TestApp } from '../integration/helpers/app';
import { flushRedis } from '../integration/helpers/redis';
import { seedMockTenant, SeededMockTenant } from '../integration/helpers/seed';
import { seedMockPricesAndDefaultCard } from '../integration/helpers/rate-card';
import { balances } from '../integration/helpers/ledger';
import { failingChecks } from '../integration/helpers/invariants';
import { formatCredits } from '../../src/modules/billing/credits.util';
import {
  ReservationService,
  ReserveInput,
} from '../../src/modules/billing/reservations/reservation.service';
import { ReservationInsufficientCreditsError } from '../../src/modules/billing/reservations/reservation.errors';
import { UsageRecorder } from '../../src/modules/billing/metering/usage-recorder.service';
import { buildUsageEvent } from '../../src/modules/billing/metering/usage-event.mapping';
import { markdownTable, printBlock } from './helpers/report';

/**
 * Plan 6b §B, service-level variant: true concurrency on one wallet, no
 * HTTP and no socket cap. Each run:
 *   phase 1: 1,000 concurrent ReservationService.reserve() calls of the same
 *            size R against a wallet funded with k·R + R/2 → exactly k
 *            succeed, the rest are 402 insufficient_credits, nothing else;
 *   phase 2: every held reservation is resolved concurrently through the
 *            real settle path (UsageRecorder.record): half settle a charge,
 *            half are pre-output failures that release.
 * The phases are separate so "exactly the affordable count" is exact: a
 * settle that ran during phase 1 would refund R − A and make one more
 * reserve affordable.
 */

const RUNS = Number(process.env.CONCURRENCY_RUNS ?? 20);
const N = Number(process.env.CONCURRENCY_REQUESTS ?? 1000);
const AFFORDABLE = Math.floor(N * 0.4);
const MODEL = 'mock-small';

interface Row {
  run: number;
  ok: number;
  refused: number;
  other: number;
  reserveMs: number;
  settleMs: number;
  settled: number;
  released: number;
}

describe('Service-level reserve concurrency on one wallet (slice 6b)', () => {
  let t: TestApp;
  let reserveUcr: bigint;
  const rows: Row[] = [];

  function input(tenant: SeededMockTenant): ReserveInput {
    return {
      tenantId: tenant.tenantId,
      apiKeyId: tenant.apiKeyId,
      usageEventId: randomUUID(),
      provider: 'mock',
      model: MODEL,
      messages: [{ content: 'service-level concurrency' }],
      maxTokens: 8,
      at: new Date(),
    };
  }

  beforeAll(async () => {
    t = await bootApp();
    await resetDb(t.prisma);
    await flushRedis(t.redis);
    await seedMockPricesAndDefaultCard(t.prisma);
    // R for this exact request, from a probe tenant.
    const probe = await seedMockTenant(t.prisma, 'svc-probe', {
      credits: '10',
    });
    reserveUcr = (await t.app.get(ReservationService).reserve(input(probe)))
      .amountUcr;
  });

  afterAll(async () => {
    if (rows.length > 0) {
      const sum = (f: (r: Row) => number) => rows.reduce((a, r) => a + f(r), 0);
      printBlock(
        `Service-level runs: ${rows.length} × ${N} concurrent reserve() on one wallet funded for ${AFFORDABLE} (R = ${reserveUcr} µcr)`,
        markdownTable(
          [
            'run',
            'reserved',
            '402',
            'other errors',
            'reserve phase ms',
            'settled',
            'released',
            'settle phase ms',
          ],
          [
            ...rows.map((r) => [
              r.run,
              r.ok,
              r.refused,
              r.other,
              r.reserveMs,
              r.settled,
              r.released,
              r.settleMs,
            ]),
            [
              'total',
              sum((r) => r.ok),
              sum((r) => r.refused),
              sum((r) => r.other),
              sum((r) => r.reserveMs),
              sum((r) => r.settled),
              sum((r) => r.released),
              sum((r) => r.settleMs),
            ],
          ],
        ),
      );
    }
    await t.drainQueues(60_000);
    await t.close();
  });

  for (let run = 1; run <= RUNS; run += 1) {
    it(`run ${run}/${RUNS}: exactly ${AFFORDABLE} of ${N} concurrent reserves succeed; all resolve; invariants hold`, async () => {
      const fund = reserveUcr * BigInt(AFFORDABLE) + reserveUcr / 2n;
      const tenant = await seedMockTenant(t.prisma, `svc-run-${run}`, {
        credits: formatCredits(fund),
      });
      const reservations = t.app.get(ReservationService);

      // Phase 1: all reserves at once.
      const inputs = Array.from({ length: N }, () => input(tenant));
      const t0 = Date.now();
      const outcomes = await Promise.allSettled(
        inputs.map((i) => reservations.reserve(i)),
      );
      const reserveMs = Date.now() - t0;
      const ok = outcomes.filter((o) => o.status === 'fulfilled');
      const refused = outcomes.filter(
        (o) =>
          o.status === 'rejected' &&
          o.reason instanceof ReservationInsufficientCreditsError,
      );
      const other = outcomes.filter(
        (o) =>
          o.status === 'rejected' &&
          !(o.reason instanceof ReservationInsufficientCreditsError),
      );
      const otherMessages = other.map((o) =>
        o.status === 'rejected' && o.reason instanceof Error
          ? o.reason.message
          : String(o),
      );
      expect(otherMessages.slice(0, 5)).toEqual([]);
      expect(ok).toHaveLength(AFFORDABLE);
      expect(refused).toHaveLength(N - AFFORDABLE);
      for (const o of ok) {
        if (o.status === 'fulfilled')
          expect(o.value.amountUcr).toBe(reserveUcr);
      }
      const mid = await balances(t.prisma, tenant.tenantId);
      expect(mid.customer_reserved).toBe(reserveUcr * BigInt(AFFORDABLE));
      expect(mid.customer_available).toBe(reserveUcr / 2n);

      // Phase 2: resolve every held reservation concurrently.
      const heldIds = inputs
        .filter((_, i) => outcomes[i].status === 'fulfilled')
        .map((i) => i.usageEventId);
      const recorder = t.app.get(UsageRecorder);
      const t1 = Date.now();
      const results = await Promise.all(
        heldIds.map((id, k) => {
          const charged = k % 2 === 0;
          return recorder.record(
            buildUsageEvent({
              id,
              tenantId: tenant.tenantId,
              apiKeyId: tenant.apiKeyId,
              clientRequestId: null,
              provider: 'mock',
              model: MODEL,
              requestedModel: MODEL,
              stream: false,
              cacheHit: false,
              outcome: charged ? 'success' : 'provider_error_before_output',
              promptTokens: charged ? 6 : 0,
              completionTokens: charged ? 8 : 0,
              usageSource: charged ? 'provider' : 'none',
              occurredAt: new Date(),
              providerCostUsdMicros: 0,
            }),
          );
        }),
      );
      const settleMs = Date.now() - t1;
      expect(results.every((r) => r === 'inserted')).toBe(true);

      const statuses = await t.prisma.reservation.groupBy({
        by: ['status'],
        where: { tenantId: tenant.tenantId },
        _count: true,
      });
      const byStatus = Object.fromEntries(
        statuses.map((s) => [s.status, s._count]),
      );
      expect(byStatus).toEqual({
        settled: Math.ceil(AFFORDABLE / 2),
        released: Math.floor(AFFORDABLE / 2),
      });
      const charges = await t.prisma.usageCharge.aggregate({
        where: { tenantId: tenant.tenantId, billable: true },
        _sum: { totalUcr: true },
      });
      const end = await balances(t.prisma, tenant.tenantId);
      expect(end.customer_reserved).toBe(0n);
      expect(end.customer_available).toBe(fund - (charges._sum.totalUcr ?? 0n));
      expect(await failingChecks(t, { sweepGraceSeconds: 0 })).toEqual([]);

      rows.push({
        run,
        ok: ok.length,
        refused: refused.length,
        other: other.length,
        reserveMs,
        settleMs,
        settled: byStatus['settled'] ?? 0,
        released: byStatus['released'] ?? 0,
      });
      process.stdout.write(
        `service run ${run}: ${ok.length} reserved / ${refused.length} refused / ${other.length} other · reserve ${reserveMs} ms · settle ${settleMs} ms\n`,
      );
    });
  }
});
