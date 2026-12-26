import * as request from 'supertest';
import { AddressInfo } from 'net';
import { randomUUID } from 'crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { resetDb } from './helpers/db';
import { bootApp, TestApp } from './helpers/app';
import { flushRedis } from './helpers/redis';
import { seedMockTenant, SeededMockTenant } from './helpers/seed';
import { seedMockPricesAndDefaultCard } from './helpers/rate-card';
import { RouterService } from '../../src/modules/router/router.service';
import { McpRepository } from '../../src/modules/mcp/mcp.repository';
import {
  ConfirmTokenPayload,
  signConfirmToken,
} from '../../src/modules/mcp/utils/confirm-token.util';
import { MCP_RATE_LIMIT_PER_MINUTE } from '../../src/modules/mcp/mcp.constants';

const ADMIN = `Bearer ${process.env.ADMIN_SECRET ?? ''}`;
const SECRET = process.env.MCP_CONFIRM_SECRET ?? '';
const TOOL_NAMES = [
  'check_budget',
  'get_cost_breakdown',
  'get_usage',
  'list_routing_rules',
  'set_budget',
  'simulate_route',
];
const ACCEPT = 'application/json, text/event-stream';

type Json = Record<string, unknown>;

function sc<T = Json>(res: CallToolResult): T {
  return res.structuredContent as T;
}

/** The error object of a tool error: the JSON in its single text item. */
function toolError(
  res: CallToolResult,
): { code: string; message: string } | undefined {
  if (res.isError !== true) return undefined;
  expect(res.structuredContent).toBeUndefined();
  const item = res.content[0];
  if (item.type !== 'text') throw new Error('tool error without text');
  return (JSON.parse(item.text) as { error: { code: string; message: string } })
    .error;
}

function errorCode(res: CallToolResult): string | undefined {
  return toolError(res)?.code;
}

function utcDay(offsetDays = 0): string {
  return new Date(Date.now() + offsetDays * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

/** First day of the current UTC month (spend inside the budget period). */
function monthStart(): string {
  return `${utcDay().slice(0, 7)}-01`;
}

describe('MCP server (integration)', () => {
  let t: TestApp;
  let baseUrl: string;
  let a: SeededMockTenant;
  let b: SeededMockTenant;
  const clients: Client[] = [];

  beforeAll(async () => {
    t = await bootApp();
    await new Promise<void>((resolve) =>
      t.server.listen(0, '127.0.0.1', () => resolve()),
    );
    baseUrl = `http://127.0.0.1:${(t.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await t.drainQueues();
    await t.close();
  });

  beforeEach(async () => {
    await t.drainQueues();
    await resetDb(t.prisma);
    await flushRedis(t.redis);
    await seedMockPricesAndDefaultCard(t.prisma);
    a = await seedMockTenant(t.prisma, 'mcp-tenant-a');
    b = await seedMockTenant(t.prisma, 'mcp-tenant-b');
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
  });

  async function connect(apiKey: string, url = baseUrl): Promise<Client> {
    const client = new Client({ name: 'mcp-int-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
    });
    await client.connect(transport);
    clients.push(client);
    return client;
  }

  async function call(
    client: Client,
    name: string,
    args: Json = {},
  ): Promise<CallToolResult> {
    return (await client.callTool({
      name,
      arguments: args,
    })) as CallToolResult;
  }

  /** A new key for `tenantId` through the admin API, optionally scoped. */
  async function createKey(tenantId: string, scopes?: string[]) {
    const res = await request(t.server)
      .post('/api/v1/keys')
      .set('Authorization', ADMIN)
      .send({ tenant_id: tenantId, name: 'mcp', ...(scopes && { scopes }) });
    expect(res.status).toBe(201);
    return res.body as { id: string; key: string; scopes: string[] };
  }

  async function auditRows(tenantId: string) {
    return t.prisma.mcpToolCall.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async function budgetOf(tenantId: string): Promise<number | null> {
    const row = await t.prisma.tenant.findUniqueOrThrow({
      where: { id: tenantId },
    });
    return row.monthlyBudgetUsd === null ? null : Number(row.monthlyBudgetUsd);
  }

  async function setBudget(tenantId: string, usd: number | null) {
    await t.prisma.tenant.update({
      where: { id: tenantId },
      data: { monthlyBudgetUsd: usd },
    });
  }

  async function seedUsage(
    tenantId: string,
    rows: Array<{
      date: string;
      provider: string;
      model: string;
      requests: number;
      input: number;
      output: number;
      cost: string;
    }>,
  ) {
    for (const r of rows) {
      await t.prisma.usageDaily.create({
        data: {
          tenantId,
          provider: r.provider,
          model: r.model,
          date: new Date(`${r.date}T00:00:00.000Z`),
          totalRequests: r.requests,
          successfulRequests: r.requests,
          promptTokens: BigInt(r.input),
          completionTokens: BigInt(r.output),
          totalTokens: BigInt(r.input + r.output),
          totalCostUsd: r.cost,
        },
      });
    }
  }

  // ── Transport and auth ────────────────────────────────────────────────────

  describe('transport and auth', () => {
    const init = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'x', version: '1' },
      },
    };

    it('rejects a missing or bad key with HTTP 401, before any MCP handling', async () => {
      const noKey = await request(t.server)
        .post('/mcp')
        .set('Accept', ACCEPT)
        .send(init);
      expect(noKey.status).toBe(401);
      const badKey = await request(t.server)
        .post('/mcp')
        .set('Authorization', 'Bearer lgk_not-a-real-key')
        .set('Accept', ACCEPT)
        .send(init);
      expect(badKey.status).toBe(401);
      await expect(connect('lgk_not-a-real-key')).rejects.toThrow(/401/);
      expect(await t.prisma.mcpToolCall.count()).toBe(0);
    });

    it('rejects a revoked key with 401', async () => {
      await t.prisma.apiKey.update({
        where: { id: a.apiKeyId },
        data: { isActive: false },
      });
      await expect(connect(a.apiKey)).rejects.toThrow(/401/);
    });

    it('answers GET and DELETE /mcp with 405 and a JSON-RPC error body', async () => {
      for (const method of ['get', 'delete'] as const) {
        const res = await request(t.server)[method]('/mcp');
        expect(res.status).toBe(405);
        expect(res.body).toEqual({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed.' },
          id: null,
        });
      }
    });

    it('serves a raw JSON-RPC initialize as JSON, with the request id header intact', async () => {
      const res = await request(t.server)
        .post('/mcp')
        .set('Authorization', `Bearer ${a.apiKey}`)
        .set('Accept', ACCEPT)
        .set('X-Request-Id', 'mcp-raw-1')
        .send(init);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.headers['x-request-id']).toBe('mcp-raw-1');
      expect(res.headers['mcp-session-id']).toBeUndefined();
      expect(res.body).toMatchObject({
        jsonrpc: '2.0',
        id: 1,
        result: { serverInfo: { name: 'llm-gateway' } },
      });
    });

    it('announces the server name, version and instructions', async () => {
      const client = await connect(a.apiKey);
      const info = client.getServerVersion();
      expect(info?.name).toBe('llm-gateway');
      expect(info?.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(client.getInstructions()).toMatch(/confirmToken/);
    });
  });

  // ── tools/list ────────────────────────────────────────────────────────────

  describe('tools/list', () => {
    it('returns exactly the 6 tools, with strict input schemas, output schemas and annotations', async () => {
      const client = await connect(a.apiKey);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(TOOL_NAMES);

      for (const tool of tools) {
        expect(tool.description).toBeTruthy();
        expect(tool.inputSchema.type).toBe('object');
        expect((tool.inputSchema as Json)['additionalProperties']).toBe(false);
        expect(tool.outputSchema?.type).toBe('object');
        const props = Object.keys(tool.inputSchema.properties ?? {});
        for (const identity of ['tenantId', 'tenant_id', 'apiKeyId']) {
          expect(props).not.toContain(identity);
        }
        if (tool.name === 'set_budget') {
          expect(tool.annotations).toEqual({
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
          });
        } else {
          expect(tool.annotations).toEqual({
            readOnlyHint: true,
            openWorldHint: false,
          });
        }
      }

      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      expect(byName.get('set_budget')?.inputSchema.required).toEqual([
        'monthlyBudgetUsd',
      ]);
      expect(byName.get('simulate_route')?.inputSchema.required).toEqual([
        'model',
      ]);
      expect(
        Object.keys(
          byName.get('get_usage')?.inputSchema.properties ?? {},
        ).sort(),
      ).toEqual(['from', 'model', 'provider', 'to']);
      expect(
        Object.keys(byName.get('check_budget')?.inputSchema.properties ?? {}),
      ).toEqual([]);
      expect(byName.get('get_cost_breakdown')?.description).toMatch(/all-time/);
    });

    it('a client that has listed tools gets tool errors back as isError results, not exceptions', async () => {
      const client = await connect(a.apiKey);
      await client.listTools(); // caches the output-schema validators
      const res = await call(client, 'set_budget', { monthlyBudgetUsd: 10 });
      expect(res.isError).toBe(true);
      expect(toolError(res)).toEqual({
        code: 'forbidden',
        message: expect.any(String) as unknown as string,
      });
      const bad = await call(client, 'get_usage', { tenantId: b.tenantId });
      expect(errorCode(bad)).toBe('invalid_input');
    });
  });

  // ── Read tools ────────────────────────────────────────────────────────────

  describe('read tools', () => {
    beforeEach(async () => {
      await seedUsage(a.tenantId, [
        {
          date: utcDay(-1),
          provider: 'openai',
          model: 'gpt-4o',
          requests: 10,
          input: 1000,
          output: 500,
          cost: '1.5',
        },
        {
          date: utcDay(-1),
          provider: 'anthropic',
          model: 'claude-haiku-4-5-20251001',
          requests: 4,
          input: 400,
          output: 200,
          cost: '0.5',
        },
        {
          date: utcDay(),
          provider: 'openai',
          model: 'gpt-4o',
          requests: 2,
          input: 100,
          output: 50,
          cost: '0.25',
        },
        {
          date: utcDay(-40),
          provider: 'openai',
          model: 'gpt-4o',
          requests: 99,
          input: 9,
          output: 9,
          cost: '9',
        },
      ]);
      await seedUsage(b.tenantId, [
        {
          date: utcDay(),
          provider: 'gemini',
          model: 'gemini-2.0-flash-001',
          requests: 7,
          input: 70,
          output: 7,
          cost: '0.7',
        },
      ]);
    });

    it('get_usage returns daily series and totals for the default 30 days', async () => {
      const client = await connect(a.apiKey);
      const res = await call(client, 'get_usage');
      expect(res.isError).toBeFalsy();
      const out = sc(res);
      expect(out['from']).toBe(utcDay(-29));
      expect(out['to']).toBe(utcDay());
      expect(out['totals']).toEqual({
        requests: 16,
        inputTokens: 1500,
        outputTokens: 750,
        costUsd: 2.25,
      });
      expect(out['series']).toEqual([
        {
          date: utcDay(-1),
          requests: 14,
          inputTokens: 1400,
          outputTokens: 700,
          costUsd: 2,
        },
        {
          date: utcDay(),
          requests: 2,
          inputTokens: 100,
          outputTokens: 50,
          costUsd: 0.25,
        },
      ]);
      expect(res.content[0]).toMatchObject({ type: 'text' });
    });

    it('get_usage honours the range and provider/model filters', async () => {
      const client = await connect(a.apiKey);
      const res = await call(client, 'get_usage', {
        from: utcDay(-1),
        to: utcDay(-1),
        provider: 'anthropic',
      });
      expect(sc(res)['totals']).toEqual({
        requests: 4,
        inputTokens: 400,
        outputTokens: 200,
        costUsd: 0.5,
      });
      const byModel = await call(client, 'get_usage', { model: 'gpt-4o' });
      expect(sc(byModel)['totals']).toMatchObject({ requests: 12 });
    });

    it('get_cost_breakdown groups by provider and by model, with all-time cache counters', async () => {
      await t.redis.set(`tenant:${a.tenantId}:cache:stats:hits`, '3');
      await t.redis.set(`tenant:${a.tenantId}:cache:stats:misses`, '1');
      await t.redis.set(
        `tenant:${a.tenantId}:cache:stats:tokens_saved`,
        '1000',
      );
      const client = await connect(a.apiKey);

      const byProvider = sc(await call(client, 'get_cost_breakdown'));
      expect(byProvider['groupBy']).toBe('provider');
      expect(byProvider['totalCostUsd']).toBeCloseTo(2.25, 10);
      expect(byProvider['groups']).toEqual([
        { key: 'openai', requests: 12, costUsd: 1.75, sharePct: 77.78 },
        { key: 'anthropic', requests: 4, costUsd: 0.5, sharePct: 22.22 },
      ]);
      expect(byProvider['cache']).toEqual({
        hits: 3,
        misses: 1,
        hitRatePct: 75,
        savedUsd: 0.002,
      });

      const byModel = sc(
        await call(client, 'get_cost_breakdown', { groupBy: 'model' }),
      );
      expect(byModel['groupBy']).toBe('model');
      expect((byModel['groups'] as Json[]).map((g) => g['key'])).toEqual([
        'gpt-4o',
        'claude-haiku-4-5-20251001',
      ]);
    });

    it('get_cost_breakdown reports zero shares when there is nothing to divide', async () => {
      const client = await connect(a.apiKey);
      const out = sc(
        await call(client, 'get_cost_breakdown', {
          from: utcDay(-80),
          to: utcDay(-79),
        }),
      );
      expect(out['groups']).toEqual([]);
      expect(out['totalCostUsd']).toBe(0);
      expect((out['cache'] as Json)['hitRatePct']).toBe(0);
    });

    it('check_budget reports no_budget, then the BudgetCheckerService thresholds', async () => {
      const client = await connect(a.apiKey);
      const none = sc(await call(client, 'check_budget'));
      expect(none).toMatchObject({
        monthlyBudgetUsd: null,
        remainingUsd: null,
        pctUsed: null,
        status: 'no_budget',
      });
      expect(Date.parse(none['periodEndsAt'] as string)).toBeGreaterThan(
        Date.now(),
      );

      await t.prisma.usageDaily.deleteMany({ where: { tenantId: a.tenantId } });
      await seedUsage(a.tenantId, [
        {
          date: monthStart(),
          provider: 'openai',
          model: 'gpt-4o',
          requests: 1,
          input: 1,
          output: 1,
          cost: '8.5',
        },
      ]);
      await setBudget(a.tenantId, 10);
      const warn = sc(await call(client, 'check_budget'));
      expect(warn).toMatchObject({
        monthlyBudgetUsd: 10,
        monthToDateSpendUsd: 8.5,
        remainingUsd: 1.5,
        status: 'warning',
      });
      expect(warn['pctUsed']).toBeCloseTo(85, 10);

      await setBudget(a.tenantId, 5);
      const over = sc(await call(client, 'check_budget'));
      expect(over).toMatchObject({ status: 'exceeded', remainingUsd: 0 });
    });

    it('list_routing_rules returns tenant and global rules in evaluation order', async () => {
      await t.prisma.routingRule.createMany({
        data: [
          {
            tenantId: a.tenantId,
            name: 'a-late',
            priority: 50,
            conditions: { tag: 'x' },
            targetProvider: 'openai',
            targetModel: 'gpt-4o',
          },
          {
            tenantId: null,
            name: 'global',
            priority: 10,
            conditions: {},
            targetProvider: 'anthropic',
            targetModel: 'claude-haiku-4-5-20251001',
          },
          {
            tenantId: a.tenantId,
            name: 'a-off',
            priority: 5,
            conditions: {},
            targetProvider: 'openai',
            targetModel: 'gpt-4o',
            isActive: false,
          },
          {
            tenantId: b.tenantId,
            name: 'b-only',
            priority: 1,
            conditions: {},
            targetProvider: 'gemini',
            targetModel: 'gemini-2.0-flash-001',
          },
        ],
      });
      const client = await connect(a.apiKey);
      const active = sc<{ rules: Json[] }>(
        await call(client, 'list_routing_rules'),
      );
      expect(active.rules.map((r) => [r['name'], r['scope']])).toEqual([
        ['global', 'global'],
        ['a-late', 'tenant'],
      ]);
      expect(active.rules[1]).toMatchObject({
        conditions: { tag: 'x' },
        targetProvider: 'openai',
        targetModel: 'gpt-4o',
        isActive: true,
      });
      const all = sc<{ rules: Json[] }>(
        await call(client, 'list_routing_rules', { includeInactive: true }),
      );
      expect(all.rules.map((r) => r['name'])).toEqual([
        'a-off',
        'global',
        'a-late',
      ]);
    });

    it('simulate_route uses the same decision as RouterService.resolve, with no side effects', async () => {
      await t.prisma.routingRule.create({
        data: {
          tenantId: a.tenantId,
          name: 'tagged',
          priority: 1,
          conditions: { tag: 'cheap' },
          targetProvider: 'gemini',
          targetModel: 'gemini-2.0-flash-001',
        },
      });
      const router = t.app.get(RouterService);
      const client = await connect(a.apiKey);
      const cases: Array<[Json, string, string]> = [
        [{ model: 'gpt-4o', tag: 'cheap' }, 'rule', 'gemini'],
        [{ model: 'gpt-4o', provider: 'anthropic' }, 'header', 'anthropic'],
        [{ model: 'gpt-4o' }, 'exact_model', 'openai'],
        [{ model: 'claude-3-new' }, 'model_prefix', 'anthropic'],
        [{ model: 'mock-small' }, 'model_prefix', 'mock'],
        [{ model: 'llama-local-7b' }, 'fallback', 'mock'],
      ];
      const rlKey = `tenant:${a.tenantId}:mcp:rl:${a.apiKeyId}`;
      const keysBefore = new Set(await t.redis.keys('*'));
      for (const [args, step, provider] of cases) {
        const out = sc(await call(client, 'simulate_route', args));
        expect(out).toMatchObject({ step, provider });
        const real = await router.resolve(
          {
            model: args['model'] as string,
            messages: [],
            tenantId: a.tenantId,
            ...(args['provider'] !== undefined && {
              xProvider: args['provider'] as string,
            }),
            ...(args['tag'] !== undefined && { xTag: args['tag'] as string }),
          },
          a.tenantId,
        );
        expect({ provider: out['provider'], model: out['model'] }).toEqual({
          provider: real.provider,
          model: real.model,
        });
        expect(typeof out['explanation']).toBe('string');
      }
      const rule = sc(
        await call(client, 'simulate_route', { model: 'gpt-4o', tag: 'cheap' }),
      )['rule'];
      expect(rule).toMatchObject({
        name: 'tagged',
        priority: 1,
        scope: 'tenant',
      });

      // Nothing but the MCP rate-limit window was written to Redis; no
      // request, usage or reservation row was created.
      const newKeys = (await t.redis.keys('*')).filter(
        (k) => !keysBefore.has(k),
      );
      expect(newKeys.filter((k) => k !== rlKey)).toEqual([]);
      expect(await t.prisma.request.count()).toBe(0);
      expect(await t.prisma.usageEvent.count()).toBe(0);
      expect(await t.prisma.reservation.count()).toBe(0);
    });

    it('simulate_route returns no_route when nothing resolves', async () => {
      await t.prisma.providerConfig.deleteMany({
        where: { tenantId: a.tenantId },
      });
      const client = await connect(a.apiKey);
      const res = await call(client, 'simulate_route', {
        model: 'mystery-model',
      });
      expect(errorCode(res)).toBe('no_route');
    });
  });

  // ── Tenant isolation and input validation ─────────────────────────────────

  describe('tenant isolation and validation', () => {
    it("tenant A's key never sees tenant B's data", async () => {
      await seedUsage(b.tenantId, [
        {
          date: utcDay(),
          provider: 'gemini',
          model: 'gemini-2.0-flash-001',
          requests: 7,
          input: 70,
          output: 7,
          cost: '0.7',
        },
      ]);
      await t.prisma.routingRule.create({
        data: {
          tenantId: b.tenantId,
          name: 'b-rule',
          priority: 1,
          conditions: {},
          targetProvider: 'gemini',
          targetModel: 'gemini-2.0-flash-001',
        },
      });
      await setBudget(b.tenantId, 42);
      const client = await connect(a.apiKey);

      expect(sc(await call(client, 'get_usage'))['series']).toEqual([]);
      expect(sc(await call(client, 'get_cost_breakdown'))['groups']).toEqual(
        [],
      );
      expect(sc(await call(client, 'list_routing_rules'))['rules']).toEqual([]);
      expect(
        sc(await call(client, 'check_budget'))['monthlyBudgetUsd'],
      ).toBeNull();
      expect(
        sc(await call(client, 'simulate_route', { model: 'gpt-4o' }))['step'],
      ).toBe('exact_model');

      const bClient = await connect(b.apiKey);
      expect(sc(await call(bClient, 'check_budget'))['monthlyBudgetUsd']).toBe(
        42,
      );
      expect(sc(await call(bClient, 'get_usage'))['totals']).toMatchObject({
        requests: 7,
      });

      // Audit rows land on the caller's tenant only.
      expect(await auditRows(a.tenantId)).toHaveLength(5);
      expect(await auditRows(b.tenantId)).toHaveLength(2);
    });

    it('rejects identity arguments and unknown keys as audited invalid_input', async () => {
      const client = await connect(a.apiKey);
      const attempts: Array<[string, Json]> = [
        ['get_usage', { tenantId: b.tenantId }],
        ['check_budget', { tenant_id: b.tenantId }],
        ['list_routing_rules', { apiKeyId: b.apiKeyId }],
        ['set_budget', { monthlyBudgetUsd: 10, tenantId: b.tenantId }],
        ['simulate_route', { model: 'gpt-4o', extra: 1 }],
      ];
      for (const [name, args] of attempts) {
        expect(errorCode(await call(client, name, args))).toBe('invalid_input');
      }
      const rows = await auditRows(a.tenantId);
      expect(rows).toHaveLength(attempts.length);
      expect(
        rows.every(
          (r) => r.outcome === 'error' && r.errorCode === 'invalid_input',
        ),
      ).toBe(true);
      expect(await auditRows(b.tenantId)).toHaveLength(0);
    });

    it('rejects bad dates, ranges and budget values as invalid_input', async () => {
      const client = await connect(a.apiKey);
      const attempts: Array<[string, Json]> = [
        ['get_usage', { from: '2026-02-30' }],
        ['get_usage', { from: '2026-1-5' }],
        ['get_usage', { to: `${utcDay()}T00:00:00Z` }],
        ['get_usage', { from: utcDay(), to: utcDay(-1) }],
        ['get_cost_breakdown', { from: utcDay(-92), to: utcDay() }],
        ['get_cost_breakdown', { groupBy: 'tenant' }],
        ['simulate_route', { model: '' }],
        ['simulate_route', { model: 'x'.repeat(101) }],
        ['set_budget', {}],
        ['set_budget', { monthlyBudgetUsd: 0 }],
        ['set_budget', { monthlyBudgetUsd: -5 }],
        ['set_budget', { monthlyBudgetUsd: 1000000 }],
        ['set_budget', { monthlyBudgetUsd: 1.23456 }],
        ['set_budget', { monthlyBudgetUsd: '10' }],
        [
          'set_budget',
          { monthlyBudgetUsd: 10, confirmToken: 'x'.repeat(2049) },
        ],
      ];
      for (const [name, args] of attempts) {
        expect([name, args, errorCode(await call(client, name, args))]).toEqual(
          [name, args, 'invalid_input'],
        );
      }
      // 92 days inclusive is allowed.
      const ok = await call(client, 'get_usage', {
        from: utcDay(-91),
        to: utcDay(),
      });
      expect(ok.isError).toBeFalsy();
    });

    it('audits a tools/call the SDK would reject (no name, non-object arguments) as invalid_input', async () => {
      const bodies: Array<{ params?: Json; tool: string; args: Json }> = [
        { tool: 'unknown', args: {} },
        { params: {}, tool: 'unknown', args: {} },
        { params: { name: 42 }, tool: 'unknown', args: {} },
        {
          params: { name: 'check_budget', arguments: [1, 2] },
          tool: 'check_budget',
          args: { value: [1, 2] },
        },
        {
          params: {
            name: 'set_budget',
            arguments: 'x'.repeat(300),
          },
          tool: 'set_budget',
          args: { value: 'x'.repeat(256) },
        },
      ];
      for (const [i, body] of bodies.entries()) {
        const res = await request(t.server)
          .post('/mcp')
          .set('Authorization', `Bearer ${a.apiKey}`)
          .set('Accept', ACCEPT)
          .send({
            jsonrpc: '2.0',
            id: i + 1,
            method: 'tools/call',
            ...(body.params !== undefined && { params: body.params }),
          });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ jsonrpc: '2.0', id: i + 1 });
        const result = res.body.result as CallToolResult;
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toBeUndefined();
        expect(errorCode(result)).toBe('invalid_input');
      }
      const rows = await auditRows(a.tenantId);
      expect(
        rows.map((r) => ({ tool: r.tool, args: r.args, code: r.errorCode })),
      ).toEqual(
        bodies.map((b) => ({
          tool: b.tool,
          args: b.args,
          code: 'invalid_input',
        })),
      );
    });

    it('audits an unknown tool name as invalid_input', async () => {
      const client = await connect(a.apiKey);
      const res = await call(client, 'drop_tables', { x: 1 });
      expect(errorCode(res)).toBe('invalid_input');
      const rows = await auditRows(a.tenantId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tool: 'drop_tables',
        errorCode: 'invalid_input',
      });
    });
  });

  // ── set_budget ────────────────────────────────────────────────────────────

  describe('set_budget', () => {
    let writer: { id: string; key: string };

    beforeEach(async () => {
      writer = await createKey(a.tenantId, ['budget:write']);
    });

    async function dryRun(client: Client, usd: number | null) {
      const res = await call(client, 'set_budget', { monthlyBudgetUsd: usd });
      expect(res.isError).toBeFalsy();
      return sc<{ confirmToken: string; [k: string]: unknown }>(res);
    }

    function forge(
      overrides: Partial<ConfirmTokenPayload>,
      secret = SECRET,
    ): string {
      return signConfirmToken(
        {
          v: 1,
          tenantId: a.tenantId,
          apiKeyId: writer.id,
          proposed: 50,
          previous: null,
          nonce: randomUUID(),
          exp: Math.floor(Date.now() / 1000) + 300,
          ...overrides,
        },
        secret,
      );
    }

    it('admin key creation accepts only allowlisted scopes', async () => {
      expect(writer).toMatchObject({ scopes: ['budget:write'] });
      const plain = await createKey(a.tenantId);
      expect(plain.scopes).toEqual([]);
      const bad = await request(t.server)
        .post('/api/v1/keys')
        .set('Authorization', ADMIN)
        .send({ tenant_id: a.tenantId, scopes: ['admin'] });
      expect(bad.status).toBe(400);
    });

    it('dry run then confirm applies the budget; enforcement sees it at once, both ways', async () => {
      // Month-to-date spend 5 against a budget of 1: exceeded, and the flag
      // UsageJob would have set is present, so the gateway answers 402.
      await seedUsage(a.tenantId, [
        {
          date: monthStart(),
          provider: 'mock',
          model: 'mock-small',
          requests: 1,
          input: 1,
          output: 1,
          cost: '5',
        },
      ]);
      await setBudget(a.tenantId, 1);
      await t.redis.set(
        `tenant:${a.tenantId}:budget:exceeded`,
        '1',
        'EX',
        3600,
      );
      const chat = () =>
        request(t.server)
          .post('/v1/chat/completions')
          .set('Authorization', `Bearer ${a.apiKey}`)
          .send({
            model: 'mock-small',
            messages: [{ role: 'user', content: `hi ${randomUUID()}` }],
          });
      expect((await chat()).status).toBe(402);

      const client = await connect(writer.key);
      const dry = await dryRun(client, 100);
      expect(dry).toMatchObject({
        applied: false,
        currentMonthlyBudgetUsd: 1,
        proposedMonthlyBudgetUsd: 100,
        monthToDateSpendUsd: 5,
        projectedStatus: 'ok',
      });
      expect(Date.parse(dry['expiresAt'] as string)).toBeGreaterThan(
        Date.now(),
      );
      expect(await budgetOf(a.tenantId)).toBe(1); // the dry run changes nothing

      const applied = await call(client, 'set_budget', {
        monthlyBudgetUsd: 100,
        confirmToken: dry.confirmToken,
      });
      expect(applied.isError).toBeFalsy();
      const out = sc(applied);
      expect(out).toMatchObject({
        applied: true,
        previousMonthlyBudgetUsd: 1,
        currentMonthlyBudgetUsd: 100,
      });
      expect(await budgetOf(a.tenantId)).toBe(100);
      expect(
        await t.redis.get(`tenant:${a.tenantId}:budget:exceeded`),
      ).toBeNull();
      expect((await chat()).status).toBe(200);
      await t.drainQueues();

      // The audit id is the confirm call's row, committed with the change.
      const confirmRow = (await auditRows(a.tenantId)).find(
        (r) => r.id === out['auditId'],
      );
      expect(confirmRow).toMatchObject({
        tool: 'set_budget',
        outcome: 'ok',
        apiKeyId: writer.id,
      });

      // Lowering it below spend blocks straight away too.
      const dry2 = await dryRun(client, 2.5);
      expect(dry2['projectedStatus']).toBe('exceeded');
      await call(client, 'set_budget', {
        monthlyBudgetUsd: 2.5,
        confirmToken: dry2.confirmToken,
      });
      expect(await t.redis.get(`tenant:${a.tenantId}:budget:exceeded`)).toBe(
        '1',
      );
      expect(
        await t.redis.ttl(`tenant:${a.tenantId}:budget:exceeded`),
      ).toBeGreaterThan(0);
      expect((await chat()).status).toBe(402);
    });

    it('null clears the budget', async () => {
      await setBudget(a.tenantId, 25.1234);
      const client = await connect(writer.key);
      const dry = await dryRun(client, null);
      expect(dry).toMatchObject({
        currentMonthlyBudgetUsd: 25.1234,
        proposedMonthlyBudgetUsd: null,
        projectedStatus: 'no_budget',
      });
      const res = await call(client, 'set_budget', {
        monthlyBudgetUsd: null,
        confirmToken: dry.confirmToken,
      });
      expect(sc(res)).toMatchObject({
        applied: true,
        previousMonthlyBudgetUsd: 25.1234,
        currentMonthlyBudgetUsd: null,
      });
      expect(await budgetOf(a.tenantId)).toBeNull();
    });

    it('rejects every bad token with the contract code and changes nothing', async () => {
      const client = await connect(writer.key);
      const dry = await dryRun(client, 50);
      const [body, sig] = dry.confirmToken.split('.');
      const flip = (s: string) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
      const otherKey = await createKey(a.tenantId, ['budget:write']);
      const cases: Array<[Json, string]> = [
        [{ monthlyBudgetUsd: 50, confirmToken: 'garbage' }, 'confirm_invalid'],
        [{ monthlyBudgetUsd: 50, confirmToken: `${body}.` }, 'confirm_invalid'],
        [
          { monthlyBudgetUsd: 50, confirmToken: `${body}.${sig}.x` },
          'confirm_invalid',
        ],
        [
          { monthlyBudgetUsd: 50, confirmToken: `${body}.${sig.slice(0, 20)}` },
          'confirm_invalid',
        ],
        [
          { monthlyBudgetUsd: 50, confirmToken: `${body}.${sig}==` },
          'confirm_invalid',
        ],
        [
          { monthlyBudgetUsd: 50, confirmToken: `${flip(body)}.${sig}` },
          'confirm_invalid',
        ],
        [
          { monthlyBudgetUsd: 50, confirmToken: `${body}.${flip(sig)}` },
          'confirm_invalid',
        ],
        [
          {
            monthlyBudgetUsd: 50,
            confirmToken: forge({}, 'another-secret-that-is-long-enough-123'),
          },
          'confirm_invalid',
        ],
        [
          {
            monthlyBudgetUsd: 50,
            confirmToken: forge({ exp: Math.floor(Date.now() / 1000) - 1 }),
          },
          'confirm_expired',
        ],
        [
          { monthlyBudgetUsd: 60, confirmToken: dry.confirmToken },
          'confirm_invalid',
        ],
        [
          {
            monthlyBudgetUsd: 50,
            confirmToken: forge({ tenantId: b.tenantId }),
          },
          'confirm_invalid',
        ],
        [
          {
            monthlyBudgetUsd: 50,
            confirmToken: forge({ apiKeyId: otherKey.id }),
          },
          'confirm_invalid',
        ],
      ];
      for (const [args, code] of cases) {
        expect([
          args,
          errorCode(await call(client, 'set_budget', args)),
        ]).toEqual([args, code]);
      }
      expect(await budgetOf(a.tenantId)).toBeNull();

      // The genuine token still works once, then is replayed.
      const ok = await call(client, 'set_budget', {
        monthlyBudgetUsd: 50,
        confirmToken: dry.confirmToken,
      });
      expect(sc(ok)['applied']).toBe(true);
      const again = await call(client, 'set_budget', {
        monthlyBudgetUsd: 50,
        confirmToken: dry.confirmToken,
      });
      expect(errorCode(again)).toBe('confirm_replayed');

      // A token from another key of the same tenant is not valid for this one.
      const otherClient = await connect(otherKey.key);
      const otherDry = await dryRun(otherClient, 70);
      expect(
        errorCode(
          await call(client, 'set_budget', {
            monthlyBudgetUsd: 70,
            confirmToken: otherDry.confirmToken,
          }),
        ),
      ).toBe('confirm_invalid');
    });

    it('budget_changed when the budget moved after the dry run', async () => {
      const client = await connect(writer.key);
      const dry = await dryRun(client, 50);
      const patch = await request(t.server)
        .patch(`/api/v1/tenants/${a.tenantId}`)
        .set('Authorization', ADMIN)
        .send({ monthly_budget_usd: 30 });
      expect(patch.status).toBe(200);
      const res = await call(client, 'set_budget', {
        monthlyBudgetUsd: 50,
        confirmToken: dry.confirmToken,
      });
      expect(errorCode(res)).toBe('budget_changed');
      expect(await budgetOf(a.tenantId)).toBe(30);
    });

    it('two concurrent confirms from the same starting budget: one applies, one gets budget_changed', async () => {
      const client = await connect(writer.key);
      const d1 = await dryRun(client, 11);
      const d2 = await dryRun(client, 22);
      const [r1, r2] = await Promise.all([
        call(client, 'set_budget', {
          monthlyBudgetUsd: 11,
          confirmToken: d1.confirmToken,
        }),
        call(client, 'set_budget', {
          monthlyBudgetUsd: 22,
          confirmToken: d2.confirmToken,
        }),
      ]);
      const outcomes = [r1, r2]
        .map((r) => (r.isError ? errorCode(r) : 'applied'))
        .sort();
      expect(outcomes).toEqual(['applied', 'budget_changed']);
      expect(await budgetOf(a.tenantId)).toBe(r1.isError ? 22 : 11);
      const rows = await auditRows(a.tenantId);
      expect(rows.filter((r) => r.outcome === 'ok')).toHaveLength(3); // 2 dry runs + 1 apply
      expect(rows.filter((r) => r.errorCode === 'budget_changed')).toHaveLength(
        1,
      );
    });

    it('forbidden without the budget:write scope, on both steps', async () => {
      const client = await connect(a.apiKey);
      expect(
        errorCode(await call(client, 'set_budget', { monthlyBudgetUsd: 50 })),
      ).toBe('forbidden');
      expect(
        errorCode(
          await call(client, 'set_budget', {
            monthlyBudgetUsd: 50,
            confirmToken: forge({ apiKeyId: a.apiKeyId }),
          }),
        ),
      ).toBe('forbidden');
      expect(await budgetOf(a.tenantId)).toBeNull();
    });

    it('reads the scope fresh: removing it takes effect on the next call', async () => {
      const client = await connect(writer.key);
      const dry = await dryRun(client, 50); // auth context is now cached
      await t.prisma.apiKey.update({
        where: { id: writer.id },
        data: { scopes: [] },
      });
      expect(
        errorCode(
          await call(client, 'set_budget', {
            monthlyBudgetUsd: 50,
            confirmToken: dry.confirmToken,
          }),
        ),
      ).toBe('forbidden');
      expect(await budgetOf(a.tenantId)).toBeNull();
    });

    it('forbidden for a demo tenant even with the scope', async () => {
      const demo = await t.prisma.tenant.create({
        data: { name: 'demo', slug: 'mcp-demo', isDemo: true },
      });
      const key = await createKey(demo.id, ['budget:write']);
      const client = await connect(key.key);
      expect(
        errorCode(await call(client, 'set_budget', { monthlyBudgetUsd: 50 })),
      ).toBe('forbidden');
      // Reads still work for demo tenants.
      expect((await call(client, 'check_budget')).isError).toBeFalsy();
    });

    it('stores exactly one audit row per call, with the token redacted', async () => {
      const client = await connect(writer.key);
      const dry = await dryRun(client, 50);
      await call(client, 'set_budget', {
        monthlyBudgetUsd: 50,
        confirmToken: dry.confirmToken,
      });
      await call(client, 'set_budget', {
        monthlyBudgetUsd: 50,
        confirmToken: dry.confirmToken,
      });
      await call(client, 'get_usage', { model: 'm'.repeat(100) });
      await call(client, 'get_usage', { provider: 'p'.repeat(300) });

      const rows = await auditRows(a.tenantId);
      expect(rows.map((r) => [r.tool, r.outcome, r.errorCode])).toEqual([
        ['set_budget', 'ok', null],
        ['set_budget', 'ok', null],
        ['set_budget', 'error', 'confirm_replayed'],
        ['get_usage', 'ok', null],
        ['get_usage', 'error', 'invalid_input'],
      ]);
      expect(rows[0].args).toEqual({ monthlyBudgetUsd: 50 });
      expect(rows[1].args).toEqual({
        monthlyBudgetUsd: 50,
        confirmToken: '[redacted]',
      });
      expect(rows[2].args).toEqual({
        monthlyBudgetUsd: 50,
        confirmToken: '[redacted]',
      });
      expect(JSON.stringify(rows)).not.toContain(
        dry.confirmToken.split('.')[1],
      );
      expect((rows[4].args as Json)['provider']).toBe('p'.repeat(256));
      for (const row of rows) {
        expect(row.apiKeyId).toBe(writer.id);
        expect(row.requestId).toBeTruthy();
        expect(row.durationMs).toBeGreaterThanOrEqual(0);
      }
    });
  });

  describe('set_budget without MCP_CONFIRM_SECRET', () => {
    let off: TestApp;
    let offUrl: string;

    beforeAll(async () => {
      off = await bootApp({ mcpConfirmSecret: null });
      await new Promise<void>((resolve) =>
        off.server.listen(0, '127.0.0.1', () => resolve()),
      );
      offUrl = `http://127.0.0.1:${(off.server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      await off.close();
    });

    it('both steps fail with writes_disabled; reads still work', async () => {
      const writer = await createKey(a.tenantId, ['budget:write']);
      const client = await connect(writer.key, offUrl);
      expect(
        errorCode(await call(client, 'set_budget', { monthlyBudgetUsd: 50 })),
      ).toBe('writes_disabled');
      const token = signConfirmToken(
        {
          v: 1,
          tenantId: a.tenantId,
          apiKeyId: writer.id,
          proposed: 50,
          previous: null,
          nonce: randomUUID(),
          exp: Math.floor(Date.now() / 1000) + 300,
        },
        SECRET,
      );
      expect(
        errorCode(
          await call(client, 'set_budget', {
            monthlyBudgetUsd: 50,
            confirmToken: token,
          }),
        ),
      ).toBe('writes_disabled');
      expect((await call(client, 'check_budget')).isError).toBeFalsy();
      expect(await budgetOf(a.tenantId)).toBeNull();
      expect((await auditRows(a.tenantId)).map((r) => r.errorCode)).toEqual([
        'writes_disabled',
        'writes_disabled',
        null,
      ]);
    });
  });

  // ── Audit table ───────────────────────────────────────────────────────────

  describe('mcp_tool_calls is append-only', () => {
    it('rejects UPDATE and DELETE, including the cascade from deleting a real tenant', async () => {
      const client = await connect(a.apiKey);
      await call(client, 'check_budget');
      const [row] = await auditRows(a.tenantId);
      await expect(
        t.prisma
          .$executeRaw`UPDATE mcp_tool_calls SET duration_ms = 0 WHERE id = ${row.id}::uuid`,
      ).rejects.toThrow(/append-only/);
      await expect(
        t.prisma.mcpToolCall.update({
          where: { id: row.id },
          data: { tool: 'x' },
        }),
      ).rejects.toThrow(/append-only/);
      await expect(
        t.prisma
          .$executeRaw`DELETE FROM mcp_tool_calls WHERE id = ${row.id}::uuid`,
      ).rejects.toThrow(/append-only/);

      // A forged purge setting does not help for a real tenant.
      await expect(
        t.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('llmgw.demo_purge_tenant', ${a.tenantId}, true)`;
          await tx.$executeRaw`DELETE FROM mcp_tool_calls WHERE tenant_id = ${a.tenantId}::uuid`;
        }),
      ).rejects.toThrow(/append-only/);

      // A bare real tenant (no billing rows) with an audit row cannot be deleted.
      const bare = await t.prisma.tenant.create({
        data: { name: 'bare', slug: 'mcp-bare' },
      });
      await t.app.get(McpRepository).insertAudit({
        id: randomUUID(),
        tenantId: bare.id,
        apiKeyId: null,
        requestId: null,
        tool: 'check_budget',
        args: {},
        outcome: 'ok',
        errorCode: null,
        durationMs: 1,
      });
      await expect(
        t.prisma.tenant.delete({ where: { id: bare.id } }),
      ).rejects.toThrow(/append-only/);
      expect(await auditRows(bare.id)).toHaveLength(1);
    });

    it('demo_purge_tenant removes a demo tenant’s audit rows', async () => {
      const demo = await t.prisma.tenant.create({
        data: { name: 'demo', slug: 'mcp-demo-purge', isDemo: true },
      });
      const key = await createKey(demo.id);
      const client = await connect(key.key);
      await call(client, 'check_budget');
      await client.close();
      expect(await auditRows(demo.id)).toHaveLength(1);
      await t.prisma.$queryRaw`SELECT demo_purge_tenant(${demo.id}::uuid)`;
      expect(await auditRows(demo.id)).toHaveLength(0);
      expect(
        await t.prisma.tenant.findUnique({ where: { id: demo.id } }),
      ).toBeNull();
    });
  });

  // ── Rate limit ────────────────────────────────────────────────────────────

  describe('rate limit', () => {
    it(`counts every POST, ${MCP_RATE_LIMIT_PER_MINUTE} a minute per key; tools/call then gets an audited rate_limited error, other methods 429`, async () => {
      // connect() = initialize + notifications/initialized: 2 POSTs.
      const client = await connect(a.apiKey);
      const results: CallToolResult[] = [];
      for (let i = 0; i < MCP_RATE_LIMIT_PER_MINUTE; i += 1) {
        results.push(await call(client, 'check_budget'));
      }
      const limited = results.filter((r) => errorCode(r) === 'rate_limited');
      expect(results.filter((r) => !r.isError)).toHaveLength(
        MCP_RATE_LIMIT_PER_MINUTE - 2,
      );
      expect(limited).toHaveLength(2);

      // Every tools/call is audited, including the limited ones.
      const rows = await auditRows(a.tenantId);
      expect(rows).toHaveLength(MCP_RATE_LIMIT_PER_MINUTE);
      expect(rows.filter((r) => r.errorCode === 'rate_limited')).toHaveLength(
        2,
      );

      // Other methods over the limit: HTTP 429 with a JSON-RPC body, not audited.
      await expect(client.listTools()).rejects.toThrow(/Rate limit exceeded/);
      const raw = await request(t.server)
        .post('/mcp')
        .set('Authorization', `Bearer ${a.apiKey}`)
        .set('Accept', ACCEPT)
        .send({ jsonrpc: '2.0', id: 9, method: 'ping' });
      expect(raw.status).toBe(429);
      expect(raw.body).toMatchObject({
        jsonrpc: '2.0',
        id: 9,
        error: { code: -32000 },
      });

      // A limited tools/call with a long name is audited under 64 characters.
      const longName = 'n'.repeat(100);
      const rawCall = await request(t.server)
        .post('/mcp')
        .set('Authorization', `Bearer ${a.apiKey}`)
        .set('Accept', ACCEPT)
        .send({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: longName, arguments: { confirmToken: 'secret' } },
        });
      expect(rawCall.status).toBe(200);
      expect(rawCall.body).toMatchObject({ id: 10, result: { isError: true } });
      const missing = await request(t.server)
        .post('/mcp')
        .set('Authorization', `Bearer ${a.apiKey}`)
        .set('Accept', ACCEPT)
        .send({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: {} });
      expect(missing.status).toBe(200);
      const after = await auditRows(a.tenantId);
      expect(after).toHaveLength(MCP_RATE_LIMIT_PER_MINUTE + 2);
      expect(after.slice(-2).map((r) => [r.tool, r.errorCode, r.args])).toEqual(
        [
          ['n'.repeat(64), 'rate_limited', { confirmToken: '[redacted]' }],
          ['unknown', 'rate_limited', {}],
        ],
      );

      // The limit is per key: another key of the same tenant is unaffected.
      const other = await createKey(a.tenantId);
      const otherClient = await connect(other.key);
      expect((await call(otherClient, 'check_budget')).isError).toBeFalsy();
    });
  });
});
