import { randomUUID } from 'crypto';
import * as request from 'supertest';
import { UsageCharge } from '@prisma/client';
import { UsageRecorder } from '../../src/modules/billing/metering/usage-recorder.service';
import { UsageEvent } from '../../src/modules/billing/metering/usage-event.types';
import { ceilTotal, Tier } from '../../src/modules/billing/rating/rating';
import { CostCalculatorService } from '../../src/modules/usage/cost-calculator.service';
import { resetDb } from './helpers/db';
import { bootApp, TestApp } from './helpers/app';
import {
  seedMockPricesAndDefaultCard,
  waitUntilPast,
} from './helpers/rate-card';
import { flushRedis } from './helpers/redis';
import { seedMockTenant, SeededMockTenant } from './helpers/seed';
import { bufferText } from './helpers/sse';
import { waitFor } from './helpers/wait';

const ADMIN = `Bearer ${process.env.ADMIN_SECRET ?? ''}`;
const RATE_CARDS = '/api/v1/admin/rate-cards';

interface ItemBody {
  provider: string;
  model: string;
  direction: 'input' | 'output';
  tier_start_tokens: number;
  ucr_per_1k_tokens: number;
}

function flat(model: string, input: number, output: number): ItemBody[] {
  return [
    {
      provider: 'mock',
      model,
      direction: 'input',
      tier_start_tokens: 0,
      ucr_per_1k_tokens: input,
    },
    {
      provider: 'mock',
      model,
      direction: 'output',
      tier_start_tokens: 0,
      ucr_per_1k_tokens: output,
    },
  ];
}

/** mock-large at its seeded default price (v1 prices both mock models). */
const LARGE_AT_V1 = flat('mock-large', 3_000_000, 15_000_000);

/**
 * Billing slice 4: every usage event gets exactly one usage_charges row in
 * the same transaction, priced by the rate-card version effective at the
 * event's occurred_at (tenant card, else default), with graduated tiers on
 * period-to-date tokens and a markup. Mock provider only.
 */
describe('Rating: rate cards and usage charges (slice 4)', () => {
  let t: TestApp;
  let tenant: SeededMockTenant;
  let defaultCardId: string;
  let defaultVersionId: string;

  function makeEvent(overrides: Partial<UsageEvent> = {}): UsageEvent {
    const now = new Date();
    return {
      id: randomUUID(),
      tenantId: tenant.tenantId,
      apiKeyId: tenant.apiKeyId,
      clientRequestId: null,
      provider: 'mock',
      model: 'mock-small',
      requestedModel: 'mock-small',
      stream: false,
      cacheHit: false,
      outcome: 'success',
      promptTokens: 10,
      completionTokens: 4,
      usageSource: 'provider',
      occurredAt: new Date(now.getTime() - 5).toISOString(),
      completedAt: now.toISOString(),
      providerCostUsdMicros: 11,
      ...overrides,
    };
  }

  const recorder = (): UsageRecorder => t.app.get(UsageRecorder);

  function chargeOf(id: string): Promise<UsageCharge> {
    return t.prisma.usageCharge.findUniqueOrThrow({
      where: { usageEventId: id },
    });
  }

  async function periodTotals() {
    return t.prisma.usagePeriodTotal.findMany({
      orderBy: [{ model: 'asc' }],
    });
  }

  /** Schedule a version via the admin API, `leadMs` in the future. */
  async function scheduleVersion(
    cardId: string,
    body: {
      markup_bps: number;
      items: ItemBody[];
      remove_models?: Array<{ provider: string; model: string }>;
    },
    leadMs = 1_200,
  ): Promise<{ id: string; version: number; effectiveFrom: Date }> {
    const effectiveFrom = new Date(Date.now() + leadMs);
    const res = await request(t.server)
      .post(`${RATE_CARDS}/${cardId}/versions`)
      .set('Authorization', ADMIN)
      .send({ effective_from: effectiveFrom.toISOString(), ...body });
    expect(res.status).toBe(201);
    const created = res.body as { id: string; version: number };
    return { id: created.id, version: created.version, effectiveFrom };
  }

  async function createTenantCard(): Promise<string> {
    const res = await request(t.server)
      .post(RATE_CARDS)
      .set('Authorization', ADMIN)
      .send({ tenant_id: tenant.tenantId, name: 'Mock tenant prices' });
    expect(res.status).toBe(201);
    return (res.body as { id: string }).id;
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
    const seeded = await seedMockPricesAndDefaultCard(t.prisma, 2000);
    defaultCardId = seeded.rateCardId;
    defaultVersionId = seeded.versionId ?? '';
    await t.app.get(CostCalculatorService).refreshPricing();
  });

  // ── Seed ───────────────────────────────────────────────────────────────

  it('the default card seed prices every mock model from model_pricing and is idempotent', async () => {
    const items = await t.prisma.rateCardItem.findMany({
      orderBy: [{ model: 'asc' }, { direction: 'asc' }],
    });
    expect(
      items.map((i) => [
        i.model,
        i.direction,
        i.tierStartTokens,
        i.ucrPer1kTokens,
      ]),
    ).toEqual([
      ['mock-large', 'input', 0n, 3_000_000n],
      ['mock-large', 'output', 0n, 15_000_000n],
      ['mock-small', 'input', 0n, 500_000n],
      ['mock-small', 'output', 0n, 1_500_000n],
    ]);
    const version = await t.prisma.rateCardVersion.findUniqueOrThrow({
      where: { id: defaultVersionId },
    });
    expect(version).toMatchObject({ version: 1, markupBps: 2000 });
    expect(version.effectiveFrom.toISOString()).toBe(
      '2026-01-01T00:00:00.000Z',
    );

    const { seedDefaultRateCard } =
      await import('../../scripts/seed-rate-card');
    const again = await seedDefaultRateCard(t.prisma);
    expect(again).toMatchObject({ created: false, rateCardId: defaultCardId });
    expect(await t.prisma.rateCardVersion.count()).toBe(1);
  });

  // ── Criterion 3: version switch at T ───────────────────────────────────

  it('a version scheduled at T prices occurred_at T−1ms at the old price and T at the new one', async () => {
    const v2 = await scheduleVersion(defaultCardId, {
      markup_bps: 0,
      items: [...flat('mock-small', 1_000_000, 3_000_000), ...LARGE_AT_V1],
    });
    expect(v2.version).toBe(2);
    await waitUntilPast(v2.effectiveFrom);

    const before = makeEvent({
      occurredAt: new Date(v2.effectiveFrom.getTime() - 1).toISOString(),
      completedAt: v2.effectiveFrom.toISOString(),
    });
    const at = makeEvent({
      occurredAt: v2.effectiveFrom.toISOString(),
      completedAt: new Date(v2.effectiveFrom.getTime() + 5).toISOString(),
    });
    expect(await recorder().record(before)).toBe('inserted');
    expect(await recorder().record(at)).toBe('inserted');

    // v1: 10 × 500 + 4 × 1500 = 11,000 base, +20% = 13,200
    expect(await chargeOf(before.id)).toMatchObject({
      rateCardVersionId: defaultVersionId,
      inputUcr: 5_000n,
      outputUcr: 6_000n,
      markupUcr: 2_200n,
      totalUcr: 13_200n,
      billable: true,
      nonBillableReason: null,
    });
    // v2: 10 × 1000 + 4 × 3000, no markup
    expect(await chargeOf(at.id)).toMatchObject({
      rateCardVersionId: v2.id,
      inputUcr: 10_000n,
      outputUcr: 12_000n,
      markupUcr: 0n,
      totalUcr: 22_000n,
    });
  });

  // ── Criterion 4: tenant override ───────────────────────────────────────

  it('a tenant card overriding one model prices it from the tenant card, others from the default', async () => {
    const cardId = await createTenantCard();
    const v1 = await scheduleVersion(cardId, {
      markup_bps: 1000,
      items: flat('mock-small', 2_000_000, 4_000_000),
    });
    expect(v1.version).toBe(1);
    await waitUntilPast(v1.effectiveFrom);

    const small = makeEvent({
      model: 'mock-small',
      requestedModel: 'mock-small',
    });
    const large = makeEvent({
      model: 'mock-large',
      requestedModel: 'mock-large',
    });
    await recorder().record(small);
    await recorder().record(large);

    // tenant: (10 × 2000 + 4 × 4000) × 1.1
    expect(await chargeOf(small.id)).toMatchObject({
      rateCardVersionId: v1.id,
      inputUcr: 20_000n,
      outputUcr: 16_000n,
      markupUcr: 3_600n,
      totalUcr: 39_600n,
    });
    // default: (10 × 3000 + 4 × 15000) × 1.2
    expect(await chargeOf(large.id)).toMatchObject({
      rateCardVersionId: defaultVersionId,
      inputUcr: 30_000n,
      outputUcr: 60_000n,
      markupUcr: 18_000n,
      totalUcr: 108_000n,
    });

    // Another tenant still gets the default price for mock-small.
    const other = await seedMockTenant(t.prisma, 'other-tenant');
    const otherEvent = makeEvent({
      tenantId: other.tenantId,
      apiKeyId: other.apiKeyId,
    });
    await recorder().record(otherEvent);
    expect((await chargeOf(otherEvent.id)).rateCardVersionId).toBe(
      defaultVersionId,
    );

    // Tenant view: merged per model, credits as decimal strings.
    const res = await request(t.server)
      .get('/api/v1/billing/rate-card')
      .set('Authorization', `Bearer ${tenant.apiKey}`);
    expect(res.status).toBe(200);
    const body = res.body as {
      usd_per_credit: string;
      models: Array<Record<string, unknown>>;
    };
    expect(body.usd_per_credit).toBe('0.001');
    expect(body.models).toEqual([
      expect.objectContaining({
        model: 'mock-large',
        source: 'default',
        rate_card_version_id: defaultVersionId,
        markup_bps: 2000,
        input: [
          {
            tier_start_tokens: 0,
            credits_per_1k_tokens: '3.000000',
            credits_per_1k_tokens_with_markup: '3.600000',
            tokens_per_credit: '333.333333',
            tokens_per_credit_with_markup: '277.777777',
          },
        ],
      }),
      expect.objectContaining({
        model: 'mock-small',
        source: 'tenant',
        rate_card_version_id: v1.id,
        markup_bps: 1000,
        output: [
          {
            tier_start_tokens: 0,
            credits_per_1k_tokens: '4.000000',
            credits_per_1k_tokens_with_markup: '4.400000',
            tokens_per_credit: '250',
            tokens_per_credit_with_markup: '227.272727',
          },
        ],
      }),
    ]);
  });

  // ── Criterion 5: non-billable charges ──────────────────────────────────

  it('unknown model, pre-output error, cache hit and 0 tokens → 0 µcr charges with a reason; totals untouched', async () => {
    const cases: Array<[Partial<UsageEvent>, string]> = [
      [
        { model: 'mock-unpriced', requestedModel: 'mock-unpriced' },
        'unknown_model',
      ],
      [
        { outcome: 'provider_error_before_output', completionTokens: 0 },
        'pre_output_error',
      ],
      [
        { outcome: 'cache_hit', cacheHit: true, providerCostUsdMicros: 0 },
        'cache_hit',
      ],
      [{ promptTokens: 0, completionTokens: 0 }, 'zero_tokens'],
      [
        {
          outcome: 'client_disconnected',
          promptTokens: 0,
          completionTokens: 0,
        },
        'zero_tokens',
      ],
    ];
    for (const [overrides, reason] of cases) {
      const event = makeEvent(overrides);
      expect(await recorder().record(event)).toBe('inserted');
      expect(await chargeOf(event.id)).toMatchObject({
        billable: false,
        nonBillableReason: reason,
        rateCardVersionId: null,
        inputUcr: 0n,
        outputUcr: 0n,
        markupUcr: 0n,
        totalUcr: 0n,
      });
    }
    expect(await periodTotals()).toEqual([]);

    // Midstream errors and disconnects with tokens ARE billed (D12).
    const midstream = makeEvent({
      outcome: 'provider_error_midstream',
      usageSource: 'estimated',
    });
    const disconnect = makeEvent({
      outcome: 'client_disconnected',
      usageSource: 'estimated',
    });
    await recorder().record(midstream);
    await recorder().record(disconnect);
    expect((await chargeOf(midstream.id)).totalUcr).toBe(13_200n);
    expect((await chargeOf(disconnect.id)).totalUcr).toBe(13_200n);
    expect(await periodTotals()).toEqual([
      expect.objectContaining({
        model: 'mock-small',
        inputTokens: 20n,
        outputTokens: 8n,
      }),
    ]);
  });

  // ── Criterion 6: replay and conflict ───────────────────────────────────

  it('replaying an event 3× → one charge, totals advanced once; same id + new payload → no second charge', async () => {
    const event = makeEvent({ promptTokens: 7, completionTokens: 3 });
    expect([
      await recorder().record(event),
      await recorder().record(event),
      await recorder().record(event),
    ]).toEqual(['inserted', 'duplicate', 'duplicate']);

    expect(await recorder().record({ ...event, completionTokens: 300 })).toBe(
      'conflict',
    );

    expect(await t.prisma.usageCharge.count()).toBe(1);
    expect(await periodTotals()).toEqual([
      expect.objectContaining({ inputTokens: 7n, outputTokens: 3n }),
    ]);
    expect(await t.prisma.usageIngestConflict.count()).toBe(1);
  });

  it('period_start is the UTC month of the stored occurred_at (after the skew clamp)', async () => {
    const late = makeEvent({
      occurredAt: '2026-11-30T23:59:59.999Z',
      completedAt: '2026-12-01T00:00:00.100Z',
    });
    const skewed = makeEvent({
      occurredAt: new Date(Date.now() + 40 * 24 * 3600 * 1000).toISOString(),
      completedAt: new Date(Date.now() + 40 * 24 * 3600 * 1000).toISOString(),
    });
    await recorder().record(late);
    await recorder().record(skewed);

    expect((await chargeOf(late.id)).periodStart.toISOString()).toBe(
      '2026-11-01T00:00:00.000Z',
    );
    const stored = await t.prisma.usageEvent.findUniqueOrThrow({
      where: { id: skewed.id },
    });
    expect(stored.clockSkewClamped).toBe(true);
    const month = new Date(
      Date.UTC(
        stored.occurredAt.getUTCFullYear(),
        stored.occurredAt.getUTCMonth(),
        1,
      ),
    );
    expect((await chargeOf(skewed.id)).periodStart.toISOString()).toBe(
      month.toISOString(),
    );
  });

  it('a rating failure rolls the event back too (event exists ⇔ event rated)', async () => {
    const { UsageChargesRepository } =
      await import('../../src/modules/billing/rating/usage-charges.repository');
    jest
      .spyOn(t.app.get(UsageChargesRepository), 'insertCharge')
      .mockRejectedValueOnce(new Error('simulated: charge insert failed'));
    const event = makeEvent();
    await expect(recorder().record(event)).rejects.toThrow(
      /charge insert failed/,
    );
    expect(await t.prisma.usageEvent.count({ where: { id: event.id } })).toBe(
      0,
    );
    expect(await periodTotals()).toEqual([]);

    expect(await recorder().record(event)).toBe('inserted');
    expect((await chargeOf(event.id)).totalUcr).toBe(13_200n);
  });

  // ── Criterion 7: concurrency across a tier boundary ────────────────────

  it('100 concurrent record() calls across tier boundaries → Σ total = ceilTotal(Σ tokens) exactly', async () => {
    const inputTiers: Tier[] = [
      { startTokens: 0n, ucrPer1k: 900n }, // 0.9 µcr/token: sub-µcr rounding
      { startTokens: 5_000n, ucrPer1k: 700n },
    ];
    const outputTiers: Tier[] = [
      { startTokens: 0n, ucrPer1k: 1_300n },
      { startTokens: 2_000n, ucrPer1k: 1_100n },
      { startTokens: 4_000n, ucrPer1k: 1_100n },
    ];
    const markup = 1_500;
    const cardId = await createTenantCard();
    const items: ItemBody[] = [
      ...inputTiers.map((tier) => ({
        provider: 'mock',
        model: 'mock-small',
        direction: 'input' as const,
        tier_start_tokens: Number(tier.startTokens),
        ucr_per_1k_tokens: Number(tier.ucrPer1k),
      })),
      ...outputTiers.map((tier) => ({
        provider: 'mock',
        model: 'mock-small',
        direction: 'output' as const,
        tier_start_tokens: Number(tier.startTokens),
        ucr_per_1k_tokens: Number(tier.ucrPer1k),
      })),
    ];
    const version = await scheduleVersion(cardId, {
      markup_bps: markup,
      items,
    });
    await waitUntilPast(version.effectiveFrom);

    // Seeded PRNG (mulberry32) for reproducible token counts.
    let seed = 0xc0ffee;
    const rand = (): number => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let r = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
    const events = Array.from({ length: 100 }, () =>
      makeEvent({
        promptTokens: 1 + Math.floor(rand() * 200),
        completionTokens: Math.floor(rand() * 100),
      }),
    );
    const sumIn = events.reduce((a, e) => a + BigInt(e.promptTokens), 0n);
    const sumOut = events.reduce((a, e) => a + BigInt(e.completionTokens), 0n);
    expect(sumIn).toBeGreaterThan(5_000n);
    expect(sumOut).toBeGreaterThan(4_000n);

    const results = await Promise.all(events.map((e) => recorder().record(e)));
    expect(results).toEqual(Array(100).fill('inserted'));

    const charges = await t.prisma.usageCharge.findMany();
    expect(charges).toHaveLength(100);
    for (const c of charges) {
      expect(c.rateCardVersionId).toBe(version.id);
      expect(c.markupUcr).toBeGreaterThanOrEqual(0n);
    }
    const sumTotal = charges.reduce((a, c) => a + c.totalUcr, 0n);
    expect(sumTotal).toBe(
      ceilTotal(inputTiers, sumIn, markup) +
        ceilTotal(outputTiers, sumOut, markup),
    );
    expect(await periodTotals()).toEqual([
      expect.objectContaining({ inputTokens: sumIn, outputTokens: sumOut }),
    ]);
  }, 60_000);

  // ── Criterion 8: DB and API rejections ─────────────────────────────────

  describe('rejections', () => {
    it('the DB rejects editing an effective version, adding items to it, and UPDATE/DELETE of charges', async () => {
      await expect(
        t.prisma.$executeRawUnsafe(
          `UPDATE rate_card_versions SET markup_bps = 0 WHERE id = '${defaultVersionId}'`,
        ),
      ).rejects.toThrow(/effective and immutable: UPDATE is not allowed/);
      await expect(
        t.prisma.$executeRawUnsafe(
          `DELETE FROM rate_card_versions WHERE id = '${defaultVersionId}'`,
        ),
      ).rejects.toThrow(/effective and immutable: DELETE is not allowed/);
      await expect(
        t.prisma.$executeRawUnsafe(`
          INSERT INTO rate_card_items (version_id, provider, model, direction, tier_start_tokens, ucr_per_1k_tokens)
          VALUES ('${defaultVersionId}', 'mock', 'mock-new', 'input', 0, 1)`),
      ).rejects.toThrow(
        /effective and immutable: INSERT of its items is not allowed/,
      );
      await expect(
        t.prisma.$executeRawUnsafe(
          `UPDATE rate_card_items SET ucr_per_1k_tokens = 1 WHERE version_id = '${defaultVersionId}'`,
        ),
      ).rejects.toThrow(
        /effective and immutable: UPDATE of its items is not allowed/,
      );

      const event = makeEvent();
      await recorder().record(event);
      await expect(
        t.prisma.$executeRawUnsafe(
          `UPDATE usage_charges SET total_ucr = 0 WHERE usage_event_id = '${event.id}'`,
        ),
      ).rejects.toThrow(/usage_charges is append-only: UPDATE is not allowed/);
      await expect(
        t.prisma.$executeRawUnsafe(
          `DELETE FROM usage_charges WHERE usage_event_id = '${event.id}'`,
        ),
      ).rejects.toThrow(/usage_charges is append-only: DELETE is not allowed/);
    });

    it('a future version can still be edited, but not moved into the past', async () => {
      const v2 = await scheduleVersion(
        defaultCardId,
        {
          markup_bps: 100,
          items: [...flat('mock-small', 1, 1), ...LARGE_AT_V1],
        },
        60_000,
      );
      await t.prisma.$executeRawUnsafe(
        `UPDATE rate_card_versions SET markup_bps = 200 WHERE id = '${v2.id}'`,
      );
      await expect(
        t.prisma.$executeRawUnsafe(
          `UPDATE rate_card_versions SET effective_from = now() - interval '1 day' WHERE id = '${v2.id}'`,
        ),
      ).rejects.toThrow(/not in the future/);
    });

    it('the API rejects a past effective_from and increasing tier prices with 422', async () => {
      const past = await request(t.server)
        .post(`${RATE_CARDS}/${defaultCardId}/versions`)
        .set('Authorization', ADMIN)
        .send({
          effective_from: new Date(Date.now() - 1_000).toISOString(),
          markup_bps: 0,
          items: flat('mock-small', 1, 1),
        });
      expect(past.status).toBe(422);
      expect(past.body).toMatchObject({ error: 'invalid_rate_card' });
      expect(past.body.message).toMatch(/effective_from must be in the future/);

      const increasing = await request(t.server)
        .post(`${RATE_CARDS}/${defaultCardId}/versions`)
        .set('Authorization', ADMIN)
        .send({
          effective_from: new Date(Date.now() + 60_000).toISOString(),
          markup_bps: 0,
          items: [
            ...flat('mock-small', 100, 100),
            {
              provider: 'mock',
              model: 'mock-small',
              direction: 'input',
              tier_start_tokens: 1000,
              ucr_per_1k_tokens: 200,
            },
          ],
        });
      expect(increasing.status).toBe(422);
      expect(increasing.body.message).toMatch(
        /mock\/mock-small input: tier prices must not increase/,
      );

      const missing = await request(t.server)
        .post(`${RATE_CARDS}/${defaultCardId}/versions`)
        .set('Authorization', ADMIN)
        .send({
          effective_from: new Date(Date.now() + 60_000).toISOString(),
          markup_bps: 0,
          items: [flat('mock-small', 1, 1)[0]],
        });
      expect(missing.status).toBe(422);
      expect(missing.body.message).toMatch(/output tiers are missing/);

      const badMarkup = await request(t.server)
        .post(`${RATE_CARDS}/${defaultCardId}/versions`)
        .set('Authorization', ADMIN)
        .send({
          effective_from: new Date(Date.now() + 60_000).toISOString(),
          markup_bps: 100_001,
          items: flat('mock-small', 1, 1),
        });
      expect(badMarkup.status).toBe(400);

      expect(await t.prisma.rateCardVersion.count()).toBe(1);
    });

    it('version numbers are max + 1, versions are listed newest first, cards are one per tenant, admin only', async () => {
      const a = await scheduleVersion(
        defaultCardId,
        { markup_bps: 1, items: [...flat('mock-small', 5, 5), ...LARGE_AT_V1] },
        60_000,
      );
      const b = await scheduleVersion(
        defaultCardId,
        { markup_bps: 2, items: [...flat('mock-small', 4, 4), ...LARGE_AT_V1] },
        120_000,
      );
      expect([a.version, b.version]).toEqual([2, 3]);

      const list = await request(t.server)
        .get(`${RATE_CARDS}/${defaultCardId}/versions`)
        .set('Authorization', ADMIN);
      expect(list.status).toBe(200);
      const versions = list.body as Array<{
        version: number;
        is_effective: boolean;
        items: unknown[];
      }>;
      expect(versions.map((v) => [v.version, v.is_effective])).toEqual([
        [3, false],
        [2, false],
        [1, true],
      ]);
      expect(versions[2].items).toContainEqual({
        provider: 'mock',
        model: 'mock-small',
        direction: 'input',
        tier_start_tokens: 0,
        ucr_per_1k_tokens: '500000',
        credits_per_1k_tokens: '0.500000',
      });

      await createTenantCard();
      const dup = await request(t.server)
        .post(RATE_CARDS)
        .set('Authorization', ADMIN)
        .send({ tenant_id: tenant.tenantId });
      expect(dup.status).toBe(409);

      const missingTenant = await request(t.server)
        .post(RATE_CARDS)
        .set('Authorization', ADMIN)
        .send({ tenant_id: randomUUID() });
      expect(missingTenant.status).toBe(404);

      const noCard = await request(t.server)
        .get(`${RATE_CARDS}/${randomUUID()}/versions`)
        .set('Authorization', ADMIN);
      expect(noCard.status).toBe(404);

      const noAuth = await request(t.server).get(RATE_CARDS);
      expect(noAuth.status).toBe(401);
      const tenantKey = await request(t.server)
        .get(RATE_CARDS)
        .set('Authorization', `Bearer ${tenant.apiKey}`);
      expect(tenantKey.status).toBe(403);
    });

    // ── Fix-up: a version must re-list every model or remove it ─────────

    describe('version timeline', () => {
      const post = (cardId: string, body: Record<string, unknown>) =>
        request(t.server)
          .post(`${RATE_CARDS}/${cardId}/versions`)
          .set('Authorization', ADMIN)
          .send(body);

      it('omitting mock-large → 422 naming it; nothing is created', async () => {
        const res = await post(defaultCardId, {
          effective_from: new Date(Date.now() + 60_000).toISOString(),
          markup_bps: 0,
          items: flat('mock-small', 1, 1),
        });
        expect(res.status).toBe(422);
        expect(res.body).toMatchObject({
          error: 'invalid_rate_card',
          missing_models: [{ provider: 'mock', model: 'mock-large' }],
        });
        expect(res.body.message).toMatch(
          /missing models priced by the latest version \(v1\): mock\/mock-large; re-list them in items or name them in remove_models/,
        );

        const unknownRemoval = await post(defaultCardId, {
          effective_from: new Date(Date.now() + 60_000).toISOString(),
          markup_bps: 0,
          items: [...flat('mock-small', 1, 1), ...LARGE_AT_V1],
          remove_models: [{ provider: 'mock', model: 'mock-unpriced' }],
        });
        expect(unknownRemoval.status).toBe(422);
        expect(unknownRemoval.body.message).toBe(
          'remove_models: mock/mock-unpriced is not priced by the latest version (v1)',
        );
        expect(await t.prisma.rateCardVersion.count()).toBe(1);
      });

      it('the same request with remove_models → created; mock-large then rates as unknown_model after T', async () => {
        const v2 = await scheduleVersion(defaultCardId, {
          markup_bps: 0,
          items: flat('mock-small', 1_000_000, 3_000_000),
          remove_models: [{ provider: 'mock', model: 'mock-large' }],
        });
        expect(v2.version).toBe(2);

        const largeBefore = makeEvent({
          model: 'mock-large',
          requestedModel: 'mock-large',
        });
        await recorder().record(largeBefore);
        expect(await chargeOf(largeBefore.id)).toMatchObject({
          rateCardVersionId: defaultVersionId,
          billable: true,
          totalUcr: 108_000n,
        });

        await waitUntilPast(v2.effectiveFrom);
        const largeAfter = makeEvent({
          model: 'mock-large',
          requestedModel: 'mock-large',
        });
        const smallAfter = makeEvent();
        await recorder().record(largeAfter);
        await recorder().record(smallAfter);
        expect(await chargeOf(largeAfter.id)).toMatchObject({
          rateCardVersionId: null,
          billable: false,
          nonBillableReason: 'unknown_model',
          totalUcr: 0n,
        });
        expect(await chargeOf(smallAfter.id)).toMatchObject({
          rateCardVersionId: v2.id,
          totalUcr: 22_000n,
        });
      });

      it('effective_from not later than the latest version → 422, even if it is in the future', async () => {
        const v2 = await scheduleVersion(
          defaultCardId,
          {
            markup_bps: 0,
            items: [...flat('mock-small', 1, 1), ...LARGE_AT_V1],
          },
          120_000,
        );
        for (const effectiveFrom of [
          new Date(v2.effectiveFrom.getTime() - 60_000),
          v2.effectiveFrom,
        ]) {
          const res = await post(defaultCardId, {
            effective_from: effectiveFrom.toISOString(),
            markup_bps: 0,
            items: [...flat('mock-small', 2, 2), ...LARGE_AT_V1],
          });
          expect(res.status).toBe(422);
          expect(res.body.message).toBe(
            `effective_from must be later than the latest version (v2)'s ${v2.effectiveFrom.toISOString()}; versions form an append-only timeline`,
          );
        }
        expect(await t.prisma.rateCardVersion.count()).toBe(2);
      });

      it('two concurrent creates at the same effective_from: one 201, one 422 (the check runs under the card lock)', async () => {
        const body = {
          effective_from: new Date(Date.now() + 60_000).toISOString(),
          markup_bps: 0,
          items: [...flat('mock-small', 1, 1), ...LARGE_AT_V1],
        };
        const results = await Promise.all([
          post(defaultCardId, body),
          post(defaultCardId, body),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
        expect(await t.prisma.rateCardVersion.count()).toBe(2);
      });
    });
  });

  // ── Criterion 9: HTTP path ─────────────────────────────────────────────

  it('a mock request through the app produces a charge = seeded mock-small price + markup', async () => {
    const content = `rate me ${randomUUID()}`;
    const promptTokens = Math.ceil(content.length / 4);

    const res = await request(t.server)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${tenant.apiKey}`)
      .send({
        model: 'mock-small',
        max_tokens: 5,
        messages: [{ role: 'user', content }],
      });
    expect(res.status).toBe(200);
    const id = res.headers['x-usage-event-id'] as string;

    await waitFor(
      async () =>
        (await t.prisma.usageCharge.count({ where: { usageEventId: id } })) ===
        1,
    );
    // 500 / 1500 µcr per token (0.0005 / 0.0015 USD per 1k at 0.001 USD per credit), +20%
    expect(await chargeOf(id)).toMatchObject({
      rateCardVersionId: defaultVersionId,
      billable: true,
      inputUcr: BigInt(500 * promptTokens),
      outputUcr: BigInt(1500 * 5),
      markupUcr: BigInt(100 * promptTokens + 300 * 5),
      totalUcr: BigInt(600 * promptTokens + 1800 * 5),
    });

    // Streamed request: same rule; and every event has exactly one charge (I4).
    const stream = await request(t.server)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${tenant.apiKey}`)
      .send({
        model: 'mock-small',
        max_tokens: 3,
        stream: true,
        messages: [{ role: 'user', content: `${content} again` }],
      })
      .buffer(true)
      .parse(bufferText);
    expect(stream.status).toBe(200);
    await waitFor(async () => (await t.prisma.usageCharge.count()) === 2);
    await t.drainQueues();
    const [{ orphans }] = await t.prisma.$queryRaw<Array<{ orphans: bigint }>>`
      SELECT count(*) AS orphans FROM usage_events e
      LEFT JOIN usage_charges c ON c.usage_event_id = e.id
      WHERE c.usage_event_id IS NULL`;
    expect(Number(orphans)).toBe(0);
  });
});
