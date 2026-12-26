import * as request from 'supertest';
import { DemoConfig } from '../../src/config/config.service';
import { decrypt } from '../../src/common/utils/encryption.util';
import { AUTH_CACHE_PREFIX } from '../../src/common/constants/redis-keys';
import { hashApiKey } from '../../src/common/utils/hash.util';
import { DemoCleanupJob } from '../../src/modules/demo/demo-cleanup.job';
import {
  TurnstileClient,
  TurnstileResult,
} from '../../src/modules/demo/turnstile.client';
import { MOCK_DUMMY_PROVIDER_KEY } from '../../scripts/lib/mock-tenant';
import { bootApp, TestApp } from './helpers/app';
import { appTables, resetDb } from './helpers/db';
import { failingChecks } from './helpers/invariants';
import { seedMockPricesAndDefaultCard } from './helpers/rate-card';
import {
  DEMO_GEMINI_PRICING,
  seedDemoPricing,
} from '../../scripts/seed-demo-pricing';
import { flushRedis } from './helpers/redis';
import { seedMockTenant, SeededMockTenant } from './helpers/seed';

/**
 * Public demo end to end: POST /api/v1/demo/session against the real
 * Postgres and Redis, with the free `mock` provider standing in for Gemini
 * and a fake Turnstile verifier (no network).
 */

const GOOD_TOKEN = 'turnstile-pass';

class FakeTurnstile {
  async verify(token: string): Promise<TurnstileResult> {
    return token === GOOD_TOKEN
      ? { success: true, errorCodes: [], unavailable: false }
      : {
          success: false,
          errorCodes: ['invalid-input-response'],
          unavailable: false,
        };
  }
}

const BASE_DEMO: Partial<DemoConfig> = {
  enabled: true,
  sessionsEnabled: true,
  provider: 'mock',
  providerApiKey: MOCK_DUMMY_PROVIDER_KEY,
  turnstileSecretKey: 'unused-by-the-fake',
  ipSalt: 'integration-test-salt-0123456789',
  allowedModels: ['mock-small'],
  rpm: 5,
  tpm: 20_000,
  maxTokens: 512,
  creditGrant: '10',
  keyTtlMinutes: 30,
  sessionsPerIpPerDay: 3,
  sessionsPerDay: 100,
  retentionHours: 24,
};

/** Tenant-owned tables the purge handles; rate_cards is excluded on purpose. */
const PURGED_TENANT_TABLES = [
  'api_keys',
  'billing_accounts',
  'cache_entries',
  'journal_entries',
  'ledger_accounts',
  'mcp_tool_calls',
  'provider_configs',
  'requests',
  'reservations',
  'routing_rules',
  'usage_charges',
  'usage_daily',
  'usage_events',
  'usage_period_totals',
];

describe('public demo (integration)', () => {
  let t: TestApp;
  const demo: Partial<DemoConfig> = { ...BASE_DEMO };

  beforeAll(async () => {
    t = await bootApp({
      demo,
      configure: (b) =>
        b.overrideProvider(TurnstileClient).useValue(new FakeTurnstile()),
    });
  });

  afterAll(async () => {
    await t.drainQueues();
    await t.close();
  });

  beforeEach(async () => {
    Object.assign(demo, BASE_DEMO);
    await t.drainQueues();
    await resetDb(t.prisma);
    await flushRedis(t.redis);
    await seedMockPricesAndDefaultCard(t.prisma);
  });

  function startSession(token = GOOD_TOKEN) {
    return request(t.server)
      .post('/api/v1/demo/session')
      .send({ turnstileToken: token });
  }

  function chat(apiKey: string, body: Record<string, unknown>) {
    return request(t.server)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${apiKey}`)
      .send(body);
  }

  const hi = [{ role: 'user', content: 'Hello demo' }];

  it('is a 404 when DEMO_MODE is off, even with a bad body', async () => {
    demo.enabled = false;
    const res = await request(t.server).post('/api/v1/demo/session').send({});
    expect(res.status).toBe(404);
  });

  it('creates a demo tenant, key, encrypted provider key, limits and credits', async () => {
    const before = Date.now();
    const res = await startSession();
    expect(res.status).toBe(201);

    const body = res.body as {
      apiKey: string;
      tenantId: string;
      expiresAt: string;
      credits: string;
      limits: Record<string, unknown>;
    };
    expect(body.apiKey).toMatch(/^lgk_[0-9a-f]{64}$/);
    expect(body.credits).toBe('10.000000');
    expect(body.limits).toEqual({
      rpm: 5,
      tpm: 20_000,
      maxTokens: 512,
      models: ['mock-small'],
    });
    const expiresMs = Date.parse(body.expiresAt);
    expect(expiresMs - before).toBeGreaterThanOrEqual(30 * 60_000 - 1000);
    expect(expiresMs - before).toBeLessThanOrEqual(30 * 60_000 + 5000);

    const tenant = await t.prisma.tenant.findUniqueOrThrow({
      where: { id: body.tenantId },
    });
    expect(tenant.isDemo).toBe(true);
    expect(tenant.slug).toMatch(/^demo-[0-9a-f]{10}$/);

    const key = await t.prisma.apiKey.findFirstOrThrow({
      where: { tenantId: tenant.id },
    });
    expect(key.keyHash).toBe(hashApiKey(body.apiKey));
    expect(key.expiresAt?.toISOString()).toBe(body.expiresAt);

    const cfg = await t.prisma.providerConfig.findFirstOrThrow({
      where: { tenantId: tenant.id },
    });
    expect(cfg).toMatchObject({
      provider: 'mock',
      rateLimitRpm: 5,
      rateLimitTpm: 20_000,
    });
    expect(cfg.apiKeyEncrypted).not.toContain(MOCK_DUMMY_PROVIDER_KEY);
    expect(
      decrypt(
        cfg.apiKeyEncrypted,
        cfg.apiKeyIv,
        Buffer.from(process.env.ENCRYPTION_KEY as string, 'hex'),
      ),
    ).toBe(MOCK_DUMMY_PROVIDER_KEY);

    const billing = await t.prisma.billingAccount.findUniqueOrThrow({
      where: { tenantId: tenant.id },
    });
    expect(billing.defaultMaxTokens).toBe(512);

    const wallet = await request(t.server)
      .get('/api/v1/billing/wallet')
      .set('Authorization', `Bearer ${body.apiKey}`);
    expect(wallet.status).toBe(200);
    expect(wallet.body).toMatchObject({ available: '10.000000' });

    const session = await t.prisma.demoSession.findFirstOrThrow();
    expect(session.tenantId).toBe(tenant.id);
    expect(session.ipHash).toMatch(/^[0-9a-f]{64}$/);
    expect(session.ipHash).not.toContain('127.0.0.1');
  });

  it('the demo key calls the gateway: allowed model works, max_tokens is clamped, other models are refused', async () => {
    const { apiKey, tenantId } = (await startSession()).body as {
      apiKey: string;
      tenantId: string;
    };

    const ok = await chat(apiKey, {
      model: 'mock-small',
      messages: hi,
      max_tokens: 4096,
    });
    expect(ok.status).toBe(200);
    expect(ok.headers['x-credits-available']).toBeDefined();
    await t.drainQueues();

    const reservation = await t.prisma.reservation.findFirstOrThrow({
      where: { tenantId },
    });
    expect(reservation.maxOutputTokens).toBe(512);

    const refused = await chat(apiKey, { model: 'gpt-4o', messages: hi });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: 'model_not_allowed' });
  });

  it('402 when the demo credits run out ("that is the billing engine working")', async () => {
    demo.creditGrant = '0.5';
    const { apiKey } = (await startSession()).body as { apiKey: string };
    const res = await chat(apiKey, { model: 'mock-small', messages: hi });
    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({ error: 'insufficient_credits' });
  });

  it('demo RPM limit applies (DEMO_RPM)', async () => {
    demo.rpm = 2;
    const { apiKey } = (await startSession()).body as { apiKey: string };
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      statuses.push(
        (await chat(apiKey, { model: 'mock-small', messages: hi })).status,
      );
    }
    expect(statuses).toEqual([200, 200, 429]);
  });

  it('an expired demo key is refused', async () => {
    const { apiKey, tenantId } = (await startSession()).body as {
      apiKey: string;
      tenantId: string;
    };
    await t.prisma.apiKey.updateMany({
      where: { tenantId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await t.redis.del(`${AUTH_CACHE_PREFIX}${hashApiKey(apiKey)}`);
    const res = await chat(apiKey, { model: 'mock-small', messages: hi });
    expect(res.status).toBe(401);
  });

  it('403 on a failed bot check, and no slot is used', async () => {
    const res = await startSession('bot');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'bot_check_failed' });
    expect(await t.prisma.demoSession.count()).toBe(0);
    expect(await t.prisma.tenant.count()).toBe(0);
  });

  it('kill switch: 503 demo_disabled', async () => {
    demo.sessionsEnabled = false;
    const res = await startSession();
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: 'demo_disabled' });
  });

  it('caps sessions per IP per day (429 demo_ip_limit with Retry-After)', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await startSession()).status).toBe(201);
    }
    const res = await startSession();
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: 'demo_ip_limit' });
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(await t.prisma.tenant.count({ where: { isDemo: true } })).toBe(3);
  });

  it('caps sessions per day in total (429 demo_daily_limit)', async () => {
    demo.sessionsPerIpPerDay = 10;
    demo.sessionsPerDay = 2;
    expect((await startSession()).status).toBe(201);
    expect((await startSession()).status).toBe(201);
    const res = await startSession();
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: 'demo_daily_limit' });
  });

  it('concurrent requests cannot exceed the cap', async () => {
    demo.sessionsPerIpPerDay = 10;
    demo.sessionsPerDay = 3;
    const results = await Promise.all(
      Array.from({ length: 8 }, () => startSession()),
    );
    const created = results.filter((r) => r.status === 201).length;
    expect(created).toBe(3);
    expect(await t.prisma.demoSession.count()).toBe(3);
  });

  describe('cleanup', () => {
    let real: SeededMockTenant;

    async function demoWithActivity(): Promise<string> {
      const { apiKey, tenantId } = (await startSession()).body as {
        apiKey: string;
        tenantId: string;
      };
      expect(
        (await chat(apiKey, { model: 'mock-small', messages: hi })).status,
      ).toBe(200);
      const streamed = await chat(apiKey, {
        model: 'mock-small',
        messages: [{ role: 'user', content: 'stream please' }],
        stream: true,
      });
      expect(streamed.status).toBe(200);
      await t.drainQueues();
      return tenantId;
    }

    async function rowsOf(tenantId: string): Promise<Record<string, number>> {
      const counts: Record<string, number> = {};
      for (const table of PURGED_TENANT_TABLES) {
        const column = (await isSnakeCase(table)) ? 'tenant_id' : '"tenantId"';
        const [{ n }] = await t.prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
          `SELECT count(*)::bigint AS n FROM "${table}" WHERE ${column} = $1::uuid`,
          tenantId,
        );
        counts[table] = Number(n);
      }
      const [{ n }] = await t.prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
        `SELECT count(*)::bigint AS n FROM ledger_postings p
         JOIN ledger_accounts a ON a.id = p.account_id WHERE a.tenant_id = $1::uuid`,
        tenantId,
      );
      counts['ledger_postings'] = Number(n);
      return counts;
    }

    async function isSnakeCase(table: string): Promise<boolean> {
      const rows = await t.prisma.$queryRaw<Array<{ column_name: string }>>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ${table}
          AND column_name = 'tenant_id'`;
      return rows.length > 0;
    }

    beforeEach(async () => {
      real = await seedMockTenant(t.prisma);
      const res = await request(t.server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${real.apiKey}`)
        .send({ model: 'mock-small', messages: hi });
      expect(res.status).toBe(200);
      await t.drainQueues();
    });

    it('purges demo tenants past retention with every row, leaves real tenants and the invariants intact', async () => {
      const demoId = await demoWithActivity();
      const before = await rowsOf(demoId);
      expect(before['usage_events']).toBeGreaterThan(0);
      expect(before['usage_charges']).toBeGreaterThan(0);
      expect(before['journal_entries']).toBeGreaterThan(0);
      expect(before['ledger_postings']).toBeGreaterThan(0);
      expect(before['reservations']).toBeGreaterThan(0);
      const realBefore = await rowsOf(real.tenantId);
      expect(await failingChecks(t)).toEqual([]);

      const job = t.app.get(DemoCleanupJob);
      // Not yet past retention: nothing happens.
      expect((await job.runOnce(new Date())).tenantsPurged).toBe(0);

      const result = await job.runOnce(new Date(Date.now() + 25 * 3_600_000));
      expect(result.tenantsPurged).toBe(1);

      expect(
        await t.prisma.tenant.findUnique({ where: { id: demoId } }),
      ).toBeNull();
      const after = await rowsOf(demoId);
      expect(Object.values(after).every((n) => n === 0)).toBe(true);
      expect(await rowsOf(real.tenantId)).toEqual(realBefore);
      expect(await failingChecks(t)).toEqual([]);
    });

    it('the database refuses to purge or delete the rows of a real tenant', async () => {
      await expect(
        t.prisma.$queryRaw`SELECT demo_purge_tenant(${real.tenantId}::uuid)`,
      ).rejects.toThrow(/not a demo tenant/);

      // Even with the purge setting forged, a real tenant's ledger stays append-only.
      await expect(
        t.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('llmgw.demo_purge_tenant', ${real.tenantId}, true)`;
          await tx.$executeRaw`DELETE FROM usage_events WHERE tenant_id = ${real.tenantId}::uuid`;
        }),
      ).rejects.toThrow(/append-only/);
      await expect(
        t.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('llmgw.demo_purge_tenant', ${real.tenantId}, true)`;
          await tx.$executeRaw`DELETE FROM ledger_postings WHERE account_id IN (SELECT id FROM ledger_accounts WHERE tenant_id = ${real.tenantId}::uuid)`;
        }),
      ).rejects.toThrow(/append-only/);
    });

    it('a demo tenant’s ledger is append-only outside the purge too', async () => {
      const demoId = await demoWithActivity();
      await expect(
        t.prisma
          .$executeRaw`DELETE FROM journal_entries WHERE tenant_id = ${demoId}::uuid`,
      ).rejects.toThrow(/append-only/);
      await expect(
        t.prisma
          .$executeRaw`DELETE FROM reservations WHERE tenant_id = ${demoId}::uuid`,
      ).rejects.toThrow(/cannot be deleted/);
    });

    it('isDemo cannot be changed after creation', async () => {
      await expect(
        t.prisma.tenant.update({
          where: { id: real.tenantId },
          data: { isDemo: true },
        }),
      ).rejects.toThrow(/isDemo/);
    });

    it('drops session rows after 48 hours', async () => {
      await startSession();
      const job = t.app.get(DemoCleanupJob);
      await job.runOnce(new Date(Date.now() + 47 * 3_600_000));
      expect(await t.prisma.demoSession.count()).toBe(1);
      await job.runOnce(new Date(Date.now() + 49 * 3_600_000));
      expect(await t.prisma.demoSession.count()).toBe(0);
    });
  });

  it('seed-demo-pricing prices the Gemini demo models on a fresh database', async () => {
    await resetDb(t.prisma);
    const first = await seedDemoPricing(t.prisma);
    expect(first.cardCreated).toBe(true);
    const items = await t.prisma.rateCardItem.findMany({
      where: { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
      orderBy: { direction: 'asc' },
    });
    // USD_PER_CREDIT 0.001: $0.0003 / 1k → 300,000 µcr; $0.0025 / 1k → 2,500,000 µcr.
    expect(
      items.map((i) => [i.direction, i.ucrPer1kTokens.toString()]),
    ).toEqual([
      ['input', '300000'],
      ['output', '2500000'],
    ]);
    expect(
      await t.prisma.rateCardItem.count({ where: { provider: 'gemini' } }),
    ).toBe(DEMO_GEMINI_PRICING.length * 2);
    // Idempotent: a second run changes nothing.
    const second = await seedDemoPricing(t.prisma);
    expect(second).toEqual({
      cardCreated: false,
      rateCardId: first.rateCardId,
    });
  });

  it('every table with a foreign key to tenants is covered by demo_purge_tenant', async () => {
    const rows = await t.prisma.$queryRaw<Array<{ table_name: string }>>`
      SELECT DISTINCT cl.relname AS table_name
      FROM pg_constraint c
      JOIN pg_class cl ON cl.oid = c.conrelid
      WHERE c.contype = 'f' AND c.confrelid = 'public.tenants'::regclass
      ORDER BY 1`;
    const referencing = rows.map((r) => r.table_name);
    // rate_cards: demo tenants never get a tenant rate card, and its FK
    // (RESTRICT) makes the purge fail loudly if one ever exists.
    const expected = [...PURGED_TENANT_TABLES, 'rate_cards'].sort();
    expect(referencing).toEqual(expected);
    // Sanity: every listed table exists.
    const tables = await appTables(t.prisma);
    for (const table of expected) expect(tables).toContain(table);
  });
});
