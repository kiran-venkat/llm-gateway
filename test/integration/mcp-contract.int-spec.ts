// MUST stay the first import: sets MCP_CONFIRM_SECRET before AppModule loads.
import { TEST_MCP_CONFIRM_SECRET } from './helpers/mcp-env';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { AddressInfo } from 'net';
import { resolve } from 'path';
import * as request from 'supertest';
import { ConfigService } from '@nestjs/config';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { bootApp, TestApp } from './helpers/app';
import { resetDb } from './helpers/db';
import { REPO_ROOT } from './helpers/env';
import { flushRedis } from './helpers/redis';
import { seedMockPricesAndDefaultCard } from './helpers/rate-card';
import { seedMockTenant } from './helpers/seed';
import {
  addProviderConfig,
  assertMatchesOutputSchema,
  assertNoLeak,
  auditCount,
  auditRows,
  callTool,
  connectMcp,
  contractSig,
  createApiKey,
  createRule,
  createTenant,
  decodePayload,
  describeOutcome,
  ERROR_CODES,
  expectOk,
  expectToolError,
  flipChar,
  Json,
  ListedTool,
  rawMcp,
  rawErrorCode,
  rawResult,
  rawToolCall,
  READ_TOOLS,
  scanKeys,
  SeededKey,
  seedUsageDaily,
  signRaw,
  signToken,
  signTokenOverJsonBytes,
  splitToken,
  tenantBudget,
  TOOL_NAMES,
  ToolName,
  ToolOutcome,
  UsageSeed,
  utcDay,
} from './helpers/mcp';

/**
 * Black-box contract tests for the MCP server (docs/plans/mcp.md).
 *
 * Written only from the contract, against the real AppModule listening on an
 * ephemeral port, with the official SDK Client + StreamableHTTPClientTransport
 * and raw fetch for HTTP-level behaviour. Every assertion traces to a
 * sentence of the contract; see the comments for the sentence.
 */

// ─── Output shapes (contract §Tools) ─────────────────────────────────────────

interface UsagePoint {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}
interface UsageOut {
  from: string;
  to: string;
  totals: UsagePoint;
  series: Array<UsagePoint & { date: string }>;
}
interface CostOut {
  from: string;
  to: string;
  groupBy: string;
  totalCostUsd: number;
  groups: Array<{
    key: string;
    requests: number;
    costUsd: number;
    sharePct: number;
  }>;
  cache: { hits: number; misses: number; hitRatePct: number; savedUsd: number };
}
interface BudgetOut {
  monthlyBudgetUsd: number | null;
  monthToDateSpendUsd: number;
  remainingUsd: number | null;
  pctUsed: number | null;
  status: string;
  periodEndsAt: string;
}
interface RouteOut {
  provider: string;
  model: string;
  step: string;
  rule: { id: string; name: string; priority: number; scope: string } | null;
  explanation: string;
}
interface RuleOut {
  id: string;
  name: string;
  priority: number;
  conditions: Json;
  targetProvider: string;
  targetModel: string;
  isActive: boolean;
  scope: string;
}
interface DryRunOut {
  applied: boolean;
  currentMonthlyBudgetUsd: number | null;
  proposedMonthlyBudgetUsd: number | null;
  monthToDateSpendUsd: number;
  projectedStatus: string;
  confirmToken: string;
  expiresAt: string;
}
interface ConfirmOut {
  applied: boolean;
  previousMonthlyBudgetUsd: number | null;
  currentMonthlyBudgetUsd: number | null;
  auditId: string;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const TOKEN_LIKE_RE = /[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/;
const OTHER_SECRET = 'some-other-secret-that-the-server-never-saw-0123456789';

const D0 = utcDay(0);
const D5 = utcDay(-5);
const D29 = utcDay(-29);
const D30 = utcDay(-30);
const D91 = utcDay(-91);
const D92 = utcDay(-92);
/** Always in an earlier calendar month than today. */
const PREV_MONTH = utcDay(-40);

/** Two-decimal percentages are compared exactly (within float noise). */
function expectPct(actual: number, expected: number): void {
  expect(Math.abs(actual - expected)).toBeLessThan(1e-9);
}

function shape<T>(structured: Json): T {
  return structured as unknown as T;
}

describe('MCP server contract (integration)', () => {
  let t: TestApp;
  let baseUrl: string;
  let openClients: Client[] = [];
  let tools: Map<string, ListedTool> | undefined;

  interface Party {
    tenantId: string;
    apiKeyId: string;
    apiKey: string;
  }
  let A: Party;
  let B: Party;

  async function listen(app: TestApp): Promise<string> {
    await app.app.listen(0, '127.0.0.1');
    const { port } = app.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  /**
   * A connected SDK client that has listed tools, like Claude Code does, so
   * the SDK validates every structuredContent it receives; closed after the
   * test.
   */
  async function mcp(apiKey: string, url = baseUrl): Promise<Client> {
    const client = await connectMcp(url, apiKey);
    openClients.push(client);
    const listed = await client.listTools();
    if (!tools) {
      tools = new Map(
        listed.tools.map((tool) => [tool.name, tool as unknown as ListedTool]),
      );
    }
    return client;
  }

  /**
   * tools/call with the suite-wide checks: a success matches the published
   * outputSchema; an error uses a contract code and leaks nothing.
   */
  async function call(
    client: Client,
    name: string,
    args: Json = {},
  ): Promise<ToolOutcome> {
    const out = await callTool(client, name, args);
    if (out.kind === 'ok') {
      assertMatchesOutputSchema(tools?.get(name), out.structured);
    }
    if (out.kind === 'tool_error') {
      expect(ERROR_CODES as readonly string[]).toContain(out.code);
      assertNoLeak(out.message, out.text);
    }
    return out;
  }

  async function ok<T>(
    client: Client,
    name: string,
    args: Json = {},
  ): Promise<T> {
    return shape<T>(expectOk(await call(client, name, args)));
  }

  // ─── Seed data ─────────────────────────────────────────────────────────────

  const aRows = (tenantId: string): UsageSeed[] => [
    {
      tenantId,
      provider: 'openai',
      model: 'gpt-4o',
      date: D0,
      requests: 3,
      promptTokens: 100,
      completionTokens: 50,
      costUsd: '0.5',
      cachedRequests: 1,
    },
    {
      tenantId,
      provider: 'anthropic',
      model: 'claude-3-5-haiku-20241022',
      date: D0,
      requests: 2,
      promptTokens: 40,
      completionTokens: 10,
      costUsd: '0.25',
    },
    {
      tenantId,
      provider: 'openai',
      model: 'gpt-4o-mini',
      date: D5,
      requests: 1,
      promptTokens: 10,
      completionTokens: 5,
      costUsd: '0.01',
    },
    {
      tenantId,
      provider: 'openai',
      model: 'gpt-4o',
      date: D29,
      requests: 4,
      promptTokens: 400,
      completionTokens: 200,
      costUsd: '1',
    },
    {
      tenantId,
      provider: 'openai',
      model: 'gpt-4o',
      date: D30,
      requests: 100,
      promptTokens: 9000,
      completionTokens: 9000,
      costUsd: '100',
    },
    {
      tenantId,
      provider: 'anthropic',
      model: 'claude-3-opus-20240229',
      date: D91,
      requests: 7,
      promptTokens: 70,
      completionTokens: 70,
      costUsd: '7',
    },
    {
      tenantId,
      provider: 'openai',
      model: 'gpt-4o',
      date: D92,
      requests: 1000,
      promptTokens: 1,
      completionTokens: 1,
      costUsd: '1000',
    },
  ];

  const bRows = (tenantId: string): UsageSeed[] => [
    {
      tenantId,
      provider: 'openai',
      model: 'gpt-4o',
      date: D0,
      requests: 1000,
      promptTokens: 50000,
      completionTokens: 50000,
      costUsd: '500',
    },
    {
      tenantId,
      provider: 'gemini',
      model: 'gemini-1.5-pro',
      date: D0,
      requests: 50,
      promptTokens: 500,
      completionTokens: 500,
      costUsd: '50',
    },
    {
      tenantId,
      provider: 'gemini',
      model: 'gemini-1.5-pro',
      date: D5,
      requests: 5,
      promptTokens: 50,
      completionTokens: 50,
      costUsd: '5',
    },
  ];

  /**
   * Tenant A: the mock seed tenant (active `mock` provider config, no
   * budget). Tenant B: budget 777, an active `gemini` config. Both have
   * usage and cache counters, B's much larger so any leak into A shows.
   */
  async function seedWorld(): Promise<void> {
    const a = await seedMockTenant(t.prisma, 'mcp-tenant-a', { credits: null });
    A = { tenantId: a.tenantId, apiKeyId: a.apiKeyId, apiKey: a.apiKey };
    const bId = await createTenant(t.prisma, {
      slug: 'mcp-tenant-b',
      monthlyBudgetUsd: '777',
    });
    const bKey = await createApiKey(t.prisma, bId);
    await addProviderConfig(t.prisma, bId, 'gemini');
    B = { tenantId: bId, ...bKey };

    await seedUsageDaily(t.prisma, [
      ...aRows(A.tenantId),
      ...bRows(B.tenantId),
    ]);

    // CacheService.getStats counters (the cache service the contract reuses).
    const cacheA = `tenant:${A.tenantId}:cache:stats`;
    const cacheB = `tenant:${B.tenantId}:cache:stats`;
    await t.redis.set(`${cacheA}:hits`, '3');
    await t.redis.set(`${cacheA}:misses`, '1');
    await t.redis.set(`${cacheA}:tokens_saved`, '5000');
    await t.redis.set(`${cacheB}:hits`, '1000');
    await t.redis.set(`${cacheB}:misses`, '0');
    await t.redis.set(`${cacheB}:tokens_saved`, '999999');
  }

  /** A fresh tenant with a key and (optionally) a budget and spend today. */
  async function budgetTenant(
    slug: string,
    budget: string | null,
    spendToday: string,
    keyOpts: { scopes?: string[] } = {},
  ): Promise<{ tenantId: string; key: SeededKey }> {
    const tenantId = await createTenant(t.prisma, {
      slug,
      monthlyBudgetUsd: budget,
    });
    const key = await createApiKey(t.prisma, tenantId, keyOpts);
    await seedUsageDaily(t.prisma, [
      {
        tenantId,
        provider: 'openai',
        model: 'gpt-4o',
        date: D0,
        requests: 1,
        promptTokens: 1,
        completionTokens: 1,
        costUsd: spendToday,
      },
      // Previous month: never part of month-to-date spend.
      {
        tenantId,
        provider: 'openai',
        model: 'gpt-4o',
        date: PREV_MONTH,
        requests: 1,
        promptTokens: 1,
        completionTokens: 1,
        costUsd: '1000',
      },
    ]);
    return { tenantId, key };
  }

  /** Everything a read-only or dry-run call must not change. */
  const SNAPSHOT_TABLES = [
    'tenants',
    'api_keys',
    'provider_configs',
    'routing_rules',
    'requests',
    'request_spans',
    'usage_daily',
    'usage_events',
    'usage_charges',
    'usage_period_totals',
    'reservations',
    'journal_entries',
    'ledger_postings',
    'cache_entries',
  ];
  async function snapshot(): Promise<Json> {
    const out: Json = {};
    for (const table of SNAPSHOT_TABLES) {
      const [{ n }] = await t.prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
        `SELECT count(*)::bigint AS n FROM "${table}"`,
      );
      out[table] = Number(n);
    }
    out['budgets'] = (
      await t.prisma.tenant.findMany({
        select: { id: true, monthlyBudgetUsd: true },
        orderBy: { id: 'asc' },
      })
    ).map((r) => `${r.id}=${r.monthlyBudgetUsd?.toString() ?? 'null'}`);
    // The MCP request's own rate-limit window and Bull bookkeeping excluded.
    const keys = (await scanKeys(t.redis, '*')).filter(
      (k) => !k.startsWith('bull:') && !/^tenant:[^:]+:mcp:rl:/.test(k),
    );
    const redis: Record<string, string> = {};
    for (const k of keys) {
      const type = await t.redis.type(k);
      redis[k] =
        type === 'string'
          ? `string:${await t.redis.get(k)}`
          : type === 'zset'
            ? `zset:${await t.redis.zcard(k)}`
            : type;
    }
    out['redis'] = redis;
    return out;
  }

  beforeAll(async () => {
    t = await bootApp();
    baseUrl = await listen(t);
    await t.prisma.$executeRawUnsafe(
      `ALTER TABLE IF EXISTS mcp_tool_calls DROP CONSTRAINT IF EXISTS mcp_contract_block`,
    );
  });

  afterAll(async () => {
    await t.drainQueues();
    await t.close();
  });

  beforeEach(async () => {
    await t.drainQueues();
    await resetDb(t.prisma);
    await flushRedis(t.redis);
    await seedWorld();
  });

  afterEach(async () => {
    const clients = openClients;
    openClients = [];
    await Promise.allSettled(clients.map((c) => c.close()));
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Discovery: "tools/list returns exactly the 6 tools, each with its schemas
  // and annotations"; "Server info: name llm-gateway, version from package.json".
  // ═══════════════════════════════════════════════════════════════════════════

  describe('discovery', () => {
    async function listTools(): Promise<ListedTool[]> {
      const client = await connectMcp(baseUrl, A.apiKey);
      openClients.push(client);
      const listed = await client.listTools();
      return listed.tools as unknown as ListedTool[];
    }

    it('tools/list returns exactly the six contract tools', async () => {
      const listed = await listTools();
      expect(listed.map((x) => x.name).sort()).toEqual([...TOOL_NAMES].sort());
    });

    it('every tool publishes an object inputSchema and an object outputSchema', async () => {
      for (const tool of await listTools()) {
        expect(tool.inputSchema).toMatchObject({ type: 'object' });
        expect(tool.outputSchema).toMatchObject({ type: 'object' });
      }
    });

    it('read tools carry readOnlyHint: true, openWorldHint: false', async () => {
      const byName = new Map((await listTools()).map((x) => [x.name, x]));
      for (const name of READ_TOOLS) {
        expect(byName.get(name)?.annotations).toMatchObject({
          readOnlyHint: true,
          openWorldHint: false,
        });
      }
    });

    it('set_budget carries readOnlyHint/destructiveHint/idempotentHint/openWorldHint all false', async () => {
      const byName = new Map((await listTools()).map((x) => [x.name, x]));
      expect(byName.get('set_budget')?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
    });

    it('input schemas are accurate and strict, and expose no identity argument', async () => {
      // "Input schemas are strict"; "tools/list must still publish accurate
      // JSON input schemas"; "No tool accepts a tenant id, API key id or any
      // other identity argument".
      const expected: Record<
        ToolName,
        { props: string[]; required: string[] }
      > = {
        get_usage: { props: ['from', 'model', 'provider', 'to'], required: [] },
        get_cost_breakdown: { props: ['from', 'groupBy', 'to'], required: [] },
        check_budget: { props: [], required: [] },
        simulate_route: {
          props: ['model', 'provider', 'tag'],
          required: ['model'],
        },
        list_routing_rules: { props: ['includeInactive'], required: [] },
        set_budget: {
          props: ['confirmToken', 'monthlyBudgetUsd'],
          required: ['monthlyBudgetUsd'],
        },
      };
      for (const tool of await listTools()) {
        const want = expected[tool.name as ToolName];
        const schema = tool.inputSchema as {
          properties?: Record<string, Json>;
          required?: string[];
          additionalProperties?: unknown;
        };
        expect({
          tool: tool.name,
          props: Object.keys(schema.properties ?? {}).sort(),
        }).toEqual({ tool: tool.name, props: want.props });
        expect({
          tool: tool.name,
          required: [...(schema.required ?? [])].sort(),
        }).toEqual({ tool: tool.name, required: want.required });
        expect({
          tool: tool.name,
          additionalProperties: schema.additionalProperties,
        }).toEqual({ tool: tool.name, additionalProperties: false });
      }
      const groupBy = (
        (await listTools()).find((x) => x.name === 'get_cost_breakdown')
          ?.inputSchema as { properties: Record<string, { enum?: string[] }> }
      ).properties['groupBy'];
      expect([...(groupBy.enum ?? [])].sort()).toEqual(['model', 'provider']);
    });

    it('server info is llm-gateway at the package.json version, with instructions for the budget flow', async () => {
      const client = await mcp(A.apiKey);
      const pkg = JSON.parse(
        readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8'),
      ) as { version: string };
      expect(client.getServerVersion()).toMatchObject({
        name: 'llm-gateway',
        version: pkg.version,
      });
      const instructions = client.getInstructions() ?? '';
      expect(instructions).toContain('set_budget');
      expect(instructions).toMatch(/confirm/i);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Auth and HTTP surface: "A missing, invalid, expired or inactive key
  // returns HTTP 401"; "GET /mcp and DELETE /mcp return 405, with a JSON-RPC
  // error body"; audit is "per authenticated tools/call".
  // ═══════════════════════════════════════════════════════════════════════════

  describe('auth and HTTP surface', () => {
    const cases: Array<[string, () => Promise<Record<string, string>>]> = [
      ['no Authorization header', async () => ({})],
      [
        'a non-Bearer scheme',
        async () => ({
          Authorization: `Basic ${Buffer.from('a:b').toString('base64')}`,
        }),
      ],
      ['an empty Bearer token', async () => ({ Authorization: 'Bearer ' })],
      [
        'a valid key without the Bearer scheme',
        async () => ({ Authorization: A.apiKey }),
      ],
      [
        'an unknown key',
        async () => ({ Authorization: `Bearer lgk_${'0'.repeat(64)}` }),
      ],
      [
        'an inactive key',
        async () => {
          const k = await createApiKey(t.prisma, A.tenantId, {
            isActive: false,
          });
          return { Authorization: `Bearer ${k.apiKey}` };
        },
      ],
      [
        'an expired key',
        async () => {
          const k = await createApiKey(t.prisma, A.tenantId, {
            expiresAt: new Date(Date.now() - 60_000),
          });
          return { Authorization: `Bearer ${k.apiKey}` };
        },
      ],
      [
        "a suspended tenant's key",
        async () => {
          const id = await createTenant(t.prisma, {
            slug: 'mcp-suspended',
            isActive: false,
          });
          const k = await createApiKey(t.prisma, id);
          return { Authorization: `Bearer ${k.apiKey}` };
        },
      ],
    ];

    it.each(cases)(
      '%s gets HTTP 401 and writes no audit row',
      async (_label, headersFor) => {
        const headers = await headersFor();
        for (const body of [
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'check_budget', arguments: {} },
          },
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        ]) {
          const res = await rawMcp(baseUrl, 'POST', headers, body);
          expect({
            status: res.status,
            body: res.body.slice(0, 300),
          }).toMatchObject({ status: 401 });
          assertNoLeak(res.body);
        }
        expect(await auditCount(t.prisma)).toBe(0);
      },
    );

    it('the SDK client cannot connect with a bad key', async () => {
      await expect(
        connectMcp(baseUrl, `lgk_${'f'.repeat(64)}`),
      ).rejects.toThrow();
      expect(await auditCount(t.prisma)).toBe(0);
    });

    it.each(['GET', 'DELETE'] as const)(
      '%s /mcp returns 405 with a JSON-RPC error body',
      async (method) => {
        const res = await rawMcp(baseUrl, method, {
          Authorization: `Bearer ${A.apiKey}`,
        });
        expect(res.status).toBe(405);
        const body = JSON.parse(res.body) as Json;
        expect(body).toMatchObject({ jsonrpc: '2.0', id: null });
        const error = body['error'] as Json;
        expect(typeof error['code']).toBe('number');
        expect(typeof error['message']).toBe('string');
        expect(await auditCount(t.prisma)).toBe(0);
      },
    );
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // get_usage. "Dates are YYYY-MM-DD, read as UTC days, with from and to
  // inclusive. The default range is the last 30 days ending today, and the
  // maximum is 92 days. A range with from > to or longer than 92 days returns
  // invalid_input." Series: "one entry per day with data, ascending".
  // ═══════════════════════════════════════════════════════════════════════════

  describe('get_usage', () => {
    // Compares the four metrics only: series points also carry `date`, which
    // each test asserts separately (the series' date list).
    function expectPoint(actual: UsagePoint, want: UsagePoint): void {
      expect({
        requests: actual.requests,
        inputTokens: actual.inputTokens,
        outputTokens: actual.outputTokens,
      }).toEqual({
        requests: want.requests,
        inputTokens: want.inputTokens,
        outputTokens: want.outputTokens,
      });
      expect(actual.costUsd).toBeCloseTo(want.costUsd, 6);
    }

    it('defaults to the last 30 days ending today (inclusive), with exact totals and an ascending daily series', async () => {
      const client = await mcp(A.apiKey);
      const out = await ok<UsageOut>(client, 'get_usage');
      expect(out.from).toBe(D29);
      expect(out.to).toBe(D0);
      // D30 (outside the window) and tenant B are excluded.
      expectPoint(out.totals, {
        requests: 10,
        inputTokens: 550,
        outputTokens: 265,
        costUsd: 1.76,
      });
      expect(out.series.map((p) => p.date)).toEqual([D29, D5, D0]);
      expectPoint(out.series[0], {
        requests: 4,
        inputTokens: 400,
        outputTokens: 200,
        costUsd: 1,
      });
      expectPoint(out.series[1], {
        requests: 1,
        inputTokens: 10,
        outputTokens: 5,
        costUsd: 0.01,
      });
      expectPoint(out.series[2], {
        requests: 5,
        inputTokens: 140,
        outputTokens: 60,
        costUsd: 0.75,
      });
      expect(Number.isInteger(out.totals.requests)).toBe(true);
      expect(typeof out.totals.costUsd).toBe('number');
    });

    it('includes both endpoints of an explicit range', async () => {
      const client = await mcp(A.apiKey);
      const out = await ok<UsageOut>(client, 'get_usage', { from: D5, to: D0 });
      expect([out.from, out.to]).toEqual([D5, D0]);
      expectPoint(out.totals, {
        requests: 6,
        inputTokens: 150,
        outputTokens: 65,
        costUsd: 0.76,
      });
      expect(out.series.map((p) => p.date)).toEqual([D5, D0]);

      const single = await ok<UsageOut>(client, 'get_usage', {
        from: D29,
        to: D29,
      });
      expect(single.totals.requests).toBe(4);
      expect(single.series.map((p) => p.date)).toEqual([D29]);

      const pair = await ok<UsageOut>(client, 'get_usage', {
        from: D30,
        to: D29,
      });
      expect(pair.totals.requests).toBe(104);
    });

    it('filters by provider and by model', async () => {
      const client = await mcp(A.apiKey);
      const anthropic = await ok<UsageOut>(client, 'get_usage', {
        provider: 'anthropic',
      });
      expectPoint(anthropic.totals, {
        requests: 2,
        inputTokens: 40,
        outputTokens: 10,
        costUsd: 0.25,
      });
      expect(anthropic.series.map((p) => p.date)).toEqual([D0]);

      const gpt4o = await ok<UsageOut>(client, 'get_usage', {
        model: 'gpt-4o',
      });
      expectPoint(gpt4o.totals, {
        requests: 7,
        inputTokens: 500,
        outputTokens: 250,
        costUsd: 1.5,
      });
      expect(gpt4o.series.map((p) => p.date)).toEqual([D29, D0]);

      const both = await ok<UsageOut>(client, 'get_usage', {
        provider: 'openai',
        model: 'gpt-4o-mini',
      });
      expect(both.totals.requests).toBe(1);
    });

    it('accepts a 92-day range and rejects a 93-day range', async () => {
      const client = await mcp(A.apiKey);
      const max = await ok<UsageOut>(client, 'get_usage', {
        from: D91,
        to: D0,
      });
      // Everything from D91 to D0, but not D92.
      expect(max.totals.requests).toBe(117);
      expect(max.totals.costUsd).toBeCloseTo(108.76, 6);
      expectToolError(
        await call(client, 'get_usage', { from: D92, to: D0 }),
        'invalid_input',
      );
    });

    it('rejects from > to', async () => {
      const client = await mcp(A.apiKey);
      expectToolError(
        await call(client, 'get_usage', { from: D0, to: D5 }),
        'invalid_input',
      );
    });

    it('rejects anything that is not a YYYY-MM-DD calendar date', async () => {
      const client = await mcp(A.apiKey);
      for (const bad of [
        '2026-13-01',
        '2026-02-30',
        '2026-1-05',
        '20261201',
        '2026-12-01T00:00:00Z',
        'yesterday',
        '',
        20261201,
        null,
      ]) {
        const out = await call(client, 'get_usage', { from: bad, to: D0 });
        if (out.kind !== 'tool_error' || out.code !== 'invalid_input') {
          throw new Error(
            `from=${JSON.stringify(bad)}: ${describeOutcome(out)}`,
          );
        }
      }
    });

    it('enforces provider <= 50 and model <= 100 characters', async () => {
      const client = await mcp(A.apiKey);
      expectToolError(
        await call(client, 'get_usage', { provider: 'p'.repeat(51) }),
        'invalid_input',
      );
      expectToolError(
        await call(client, 'get_usage', { model: 'm'.repeat(101) }),
        'invalid_input',
      );
      expect(
        (await ok<UsageOut>(client, 'get_usage', { provider: 'p'.repeat(50) }))
          .totals.requests,
      ).toBe(0);
      expect(
        (await ok<UsageOut>(client, 'get_usage', { model: 'm'.repeat(100) }))
          .totals.requests,
      ).toBe(0);
    });

    it('returns zero totals and an empty series for a tenant without usage', async () => {
      const id = await createTenant(t.prisma, { slug: 'mcp-empty' });
      const key = await createApiKey(t.prisma, id);
      const out = await ok<UsageOut>(await mcp(key.apiKey), 'get_usage');
      expect(out.totals).toMatchObject({
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      });
      expect(out.series).toEqual([]);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // get_cost_breakdown. "groups ... costUsd desc"; "sharePct and hitRatePct
  // are 0–100 with 2 decimals, and 0 when there is nothing to divide";
  // "Source: reuse the analytics cost and cache services".
  // ═══════════════════════════════════════════════════════════════════════════

  describe('get_cost_breakdown', () => {
    function expectGroups(
      actual: CostOut['groups'],
      want: CostOut['groups'],
    ): void {
      expect(actual.map((g) => [g.key, g.requests])).toEqual(
        want.map((g) => [g.key, g.requests]),
      );
      actual.forEach((g, i) => {
        expect(g.costUsd).toBeCloseTo(want[i].costUsd, 6);
        expectPct(g.sharePct, want[i].sharePct);
      });
    }

    it('defaults to groupBy provider over the last 30 days, costUsd desc, 2-decimal shares', async () => {
      const out = await ok<CostOut>(await mcp(A.apiKey), 'get_cost_breakdown');
      expect([out.from, out.to, out.groupBy]).toEqual([D29, D0, 'provider']);
      expect(out.totalCostUsd).toBeCloseTo(1.76, 6);
      expectGroups(out.groups, [
        { key: 'openai', requests: 8, costUsd: 1.51, sharePct: 85.8 },
        { key: 'anthropic', requests: 2, costUsd: 0.25, sharePct: 14.2 },
      ]);
    });

    it('groups by model', async () => {
      const out = await ok<CostOut>(await mcp(A.apiKey), 'get_cost_breakdown', {
        groupBy: 'model',
      });
      expect(out.groupBy).toBe('model');
      expectGroups(out.groups, [
        { key: 'gpt-4o', requests: 7, costUsd: 1.5, sharePct: 85.23 },
        {
          key: 'claude-3-5-haiku-20241022',
          requests: 2,
          costUsd: 0.25,
          sharePct: 14.2,
        },
        { key: 'gpt-4o-mini', requests: 1, costUsd: 0.01, sharePct: 0.57 },
      ]);
    });

    it('respects an explicit inclusive range', async () => {
      const out = await ok<CostOut>(await mcp(A.apiKey), 'get_cost_breakdown', {
        from: D5,
        to: D0,
      });
      expect(out.totalCostUsd).toBeCloseTo(0.76, 6);
      expectGroups(out.groups, [
        { key: 'openai', requests: 4, costUsd: 0.51, sharePct: 67.11 },
        { key: 'anthropic', requests: 2, costUsd: 0.25, sharePct: 32.89 },
      ]);
    });

    it('reports cache hits, misses, hit rate and savings from the cache service', async () => {
      const out = await ok<CostOut>(await mcp(A.apiKey), 'get_cost_breakdown');
      expect(out.cache.hits).toBe(3);
      expect(out.cache.misses).toBe(1);
      expectPct(out.cache.hitRatePct, 75);
      // savedUsd must agree with the existing analytics cache endpoint.
      const rest = await request(t.server)
        .get('/api/v1/analytics/cache')
        .set('Authorization', `Bearer ${A.apiKey}`);
      expect(rest.status).toBe(200);
      const saved = (rest.body as { cost_saved_usd: number }).cost_saved_usd;
      expect(saved).toBeGreaterThan(0);
      expect(out.cache.savedUsd).toBeCloseTo(saved, 6);
    });

    it('returns 0 for every ratio when there is nothing to divide', async () => {
      const id = await createTenant(t.prisma, { slug: 'mcp-zero' });
      const key = await createApiKey(t.prisma, id);
      const client = await mcp(key.apiKey);
      const empty = await ok<CostOut>(client, 'get_cost_breakdown');
      expect(empty.totalCostUsd).toBe(0);
      expect(empty.groups).toEqual([]);
      expect(empty.cache).toMatchObject({
        hits: 0,
        misses: 0,
        hitRatePct: 0,
        savedUsd: 0,
      });

      // Requests but zero cost: shares are 0, not NaN.
      await seedUsageDaily(t.prisma, [
        {
          tenantId: id,
          provider: 'openai',
          model: 'gpt-4o',
          date: D0,
          requests: 5,
          promptTokens: 1,
          completionTokens: 1,
          costUsd: '0',
        },
      ]);
      const free = await ok<CostOut>(client, 'get_cost_breakdown');
      expect(free.totalCostUsd).toBe(0);
      expect(free.groups).toMatchObject([
        { key: 'openai', requests: 5, costUsd: 0, sharePct: 0 },
      ]);
    });

    it('rejects an unknown groupBy, from > to and ranges over 92 days', async () => {
      const client = await mcp(A.apiKey);
      for (const args of [
        { groupBy: 'day' },
        { groupBy: 'PROVIDER' },
        { groupBy: '' },
        { from: D0, to: D5 },
        { from: D92, to: D0 },
      ]) {
        const out = await call(client, 'get_cost_breakdown', args);
        if (out.kind !== 'tool_error' || out.code !== 'invalid_input') {
          throw new Error(`${JSON.stringify(args)}: ${describeOutcome(out)}`);
        }
      }
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // check_budget. "Use the same semantics and thresholds as
  // BudgetCheckerService" (warning at >= 80%, exceeded at >= 100%, spend =
  // this month's usage_daily); status 'no_budget' when no budget.
  // ═══════════════════════════════════════════════════════════════════════════

  describe('check_budget', () => {
    function expectPeriodEnd(iso: string): void {
      expect(iso).toMatch(ISO_DATETIME_RE);
      const ms = Date.parse(iso);
      expect(ms).toBeGreaterThan(Date.now());
      expect(ms).toBeLessThanOrEqual(Date.now() + 32 * 24 * 3600 * 1000);
    }

    it('reports no_budget with null budget fields when no budget is set', async () => {
      const { key } = await budgetTenant('mcp-nobudget', null, '5');
      const out = await ok<BudgetOut>(await mcp(key.apiKey), 'check_budget');
      expect(out.status).toBe('no_budget');
      expect(out.monthlyBudgetUsd).toBeNull();
      expect(out.remainingUsd).toBeNull();
      expect(out.pctUsed).toBeNull();
      expect(typeof out.monthToDateSpendUsd).toBe('number');
      expectPeriodEnd(out.periodEndsAt);
    });

    it('reports ok with exact month-to-date spend, remaining and percentage', async () => {
      const { key } = await budgetTenant('mcp-ok', '10', '5');
      const out = await ok<BudgetOut>(await mcp(key.apiKey), 'check_budget');
      expect(out.status).toBe('ok');
      expect(out.monthlyBudgetUsd).toBe(10);
      // The previous-month row (1000) is not month-to-date.
      expect(out.monthToDateSpendUsd).toBeCloseTo(5, 6);
      expect(out.remainingUsd).toBeCloseTo(5, 6);
      expect(out.pctUsed).toBeCloseTo(50, 2);
      expectPeriodEnd(out.periodEndsAt);
    });

    it.each([
      ['7.99', 'ok'],
      ['8', 'warning'],
      ['9.99', 'warning'],
      ['10', 'exceeded'],
      ['15', 'exceeded'],
    ])('spend %s of a 10 USD budget is %s', async (spend, status) => {
      const { key } = await budgetTenant(
        `mcp-th-${spend.replace('.', '-')}`,
        '10',
        spend,
      );
      const out = await ok<BudgetOut>(await mcp(key.apiKey), 'check_budget');
      expect(out.status).toBe(status);
      expect(out.pctUsed).toBeCloseTo(Number(spend) * 10, 2);
    });

    it('rejects any argument', async () => {
      const client = await mcp(A.apiKey);
      expectToolError(
        await call(client, 'check_budget', { month: '2026-12' }),
        'invalid_input',
      );
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // list_routing_rules. "in the same order the router evaluates them"
  // (priority ascending); scope tenant | global; includeInactive default false.
  // ═══════════════════════════════════════════════════════════════════════════

  describe('list_routing_rules', () => {
    let ids: Record<string, string>;

    beforeEach(async () => {
      ids = {
        aHigh: await createRule(t.prisma, {
          tenantId: A.tenantId,
          name: 'a-high',
          priority: 10,
          conditions: { model_pattern: 'gpt-*' },
          targetProvider: 'anthropic',
          targetModel: 'claude-3-5-haiku-20241022',
        }),
        gMid: await createRule(t.prisma, {
          tenantId: null,
          name: 'g-mid',
          priority: 20,
          conditions: {},
          targetProvider: 'openai',
          targetModel: 'gpt-4o-mini',
        }),
        aOff: await createRule(t.prisma, {
          tenantId: A.tenantId,
          name: 'a-off',
          priority: 25,
          conditions: {},
          targetProvider: 'openai',
          targetModel: 'gpt-4o',
          isActive: false,
        }),
        aLow: await createRule(t.prisma, {
          tenantId: A.tenantId,
          name: 'a-low',
          priority: 30,
          conditions: { tag: 'batch' },
          targetProvider: 'gemini',
          targetModel: 'gemini-1.5-flash',
        }),
        bSecret: await createRule(t.prisma, {
          tenantId: B.tenantId,
          name: 'b-secret',
          priority: 5,
          conditions: {},
          targetProvider: 'gemini',
          targetModel: 'gemini-1.5-pro',
        }),
      };
    });

    it('lists active tenant and global rules in evaluation order with every field', async () => {
      const client = await mcp(A.apiKey);
      const out = await ok<{ rules: RuleOut[] }>(client, 'list_routing_rules');
      expect(out.rules.map((r) => r.name)).toEqual([
        'a-high',
        'g-mid',
        'a-low',
      ]);
      expect(out.rules[0]).toMatchObject({
        id: ids.aHigh,
        name: 'a-high',
        priority: 10,
        conditions: { model_pattern: 'gpt-*' },
        targetProvider: 'anthropic',
        targetModel: 'claude-3-5-haiku-20241022',
        isActive: true,
        scope: 'tenant',
      });
      expect(out.rules[1]).toMatchObject({
        id: ids.gMid,
        name: 'g-mid',
        priority: 20,
        conditions: {},
        targetProvider: 'openai',
        targetModel: 'gpt-4o-mini',
        isActive: true,
        scope: 'global',
      });
      const explicit = await ok<{ rules: RuleOut[] }>(
        client,
        'list_routing_rules',
        { includeInactive: false },
      );
      expect(explicit.rules.map((r) => r.id)).toEqual(
        out.rules.map((r) => r.id),
      );
    });

    it('includeInactive adds inactive rules in priority order', async () => {
      const out = await ok<{ rules: RuleOut[] }>(
        await mcp(A.apiKey),
        'list_routing_rules',
        { includeInactive: true },
      );
      expect(out.rules.map((r) => r.name)).toEqual([
        'a-high',
        'g-mid',
        'a-off',
        'a-low',
      ]);
      expect(out.rules.find((r) => r.name === 'a-off')?.isActive).toBe(false);
    });

    it("never lists another tenant's rules", async () => {
      const client = await mcp(A.apiKey);
      for (const includeInactive of [false, true]) {
        const out = await ok<{ rules: RuleOut[] }>(
          client,
          'list_routing_rules',
          { includeInactive },
        );
        expect(out.rules.map((r) => r.id)).not.toContain(ids.bSecret);
      }
      const asB = await ok<{ rules: RuleOut[] }>(
        await mcp(B.apiKey),
        'list_routing_rules',
        { includeInactive: true },
      );
      expect(asB.rules.map((r) => r.name)).toEqual(['b-secret', 'g-mid']);
    });

    it('rejects a non-boolean includeInactive', async () => {
      const client = await mcp(A.apiKey);
      expectToolError(
        await call(client, 'list_routing_rules', { includeInactive: 'true' }),
        'invalid_input',
      );
      expectToolError(
        await call(client, 'list_routing_rules', { includeInactive: 1 }),
        'invalid_input',
      );
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // simulate_route. "the same decision code as RouterService.resolve":
  // header → rules (priority asc, tenant + global, active) → exact model →
  // model prefix → first active provider config; "When no route resolves,
  // return a tool error with code no_route"; "No side effects".
  // ═══════════════════════════════════════════════════════════════════════════

  describe('simulate_route', () => {
    async function route(client: Client, args: Json): Promise<RouteOut> {
      const out = await ok<RouteOut>(client, 'simulate_route', args);
      expect(typeof out.explanation).toBe('string');
      expect(out.explanation.length).toBeGreaterThan(0);
      return out;
    }

    it('step header: provider simulates x-provider and wins over every rule', async () => {
      await createRule(t.prisma, {
        tenantId: A.tenantId,
        name: 'catch-all',
        priority: 1,
        conditions: {},
        targetProvider: 'gemini',
        targetModel: 'gemini-1.5-pro',
      });
      const out = await route(await mcp(A.apiKey), {
        model: 'gpt-4o',
        provider: 'anthropic',
      });
      expect(out).toMatchObject({
        provider: 'anthropic',
        model: 'gpt-4o',
        step: 'header',
        rule: null,
      });
    });

    it('step rule: the lowest-priority-number matching rule wins (tenant rule)', async () => {
      const tenantRule = await createRule(t.prisma, {
        tenantId: A.tenantId,
        name: 'a-gpt',
        priority: 10,
        conditions: { model_pattern: 'gpt-*' },
        targetProvider: 'anthropic',
        targetModel: 'claude-3-5-haiku-20241022',
      });
      await createRule(t.prisma, {
        tenantId: null,
        name: 'g-gpt',
        priority: 20,
        conditions: { model_pattern: 'gpt-*' },
        targetProvider: 'gemini',
        targetModel: 'gemini-1.5-pro',
      });
      const out = await route(await mcp(A.apiKey), { model: 'gpt-4o' });
      expect(out).toMatchObject({
        provider: 'anthropic',
        model: 'claude-3-5-haiku-20241022',
        step: 'rule',
        rule: { id: tenantRule, name: 'a-gpt', priority: 10, scope: 'tenant' },
      });
    });

    it('step rule: a global rule with a lower priority number wins (scope global)', async () => {
      await createRule(t.prisma, {
        tenantId: A.tenantId,
        name: 'a-gpt',
        priority: 10,
        conditions: { model_pattern: 'gpt-*' },
        targetProvider: 'anthropic',
        targetModel: 'claude-3-5-haiku-20241022',
      });
      const globalRule = await createRule(t.prisma, {
        tenantId: null,
        name: 'g-gpt',
        priority: 5,
        conditions: { model_pattern: 'gpt-*' },
        targetProvider: 'gemini',
        targetModel: 'gemini-1.5-pro',
      });
      const out = await route(await mcp(A.apiKey), { model: 'gpt-4o' });
      expect(out).toMatchObject({
        provider: 'gemini',
        model: 'gemini-1.5-pro',
        step: 'rule',
        rule: { id: globalRule, name: 'g-gpt', priority: 5, scope: 'global' },
      });
    });

    it('tag simulates x-tag for tag conditions', async () => {
      await createRule(t.prisma, {
        tenantId: A.tenantId,
        name: 'batch',
        priority: 10,
        conditions: { tag: 'batch' },
        targetProvider: 'gemini',
        targetModel: 'gemini-1.5-flash',
      });
      const client = await mcp(A.apiKey);
      expect(
        await route(client, { model: 'gpt-4o', tag: 'batch' }),
      ).toMatchObject({
        provider: 'gemini',
        model: 'gemini-1.5-flash',
        step: 'rule',
      });
      expect(await route(client, { model: 'gpt-4o' })).toMatchObject({
        provider: 'openai',
        step: 'exact_model',
        rule: null,
      });
      expect(
        await route(client, { model: 'gpt-4o', tag: 'other' }),
      ).toMatchObject({ step: 'exact_model' });
    });

    it("skips inactive rules, token-bound rules (no max_tokens in a simulation) and other tenants' rules", async () => {
      await createRule(t.prisma, {
        tenantId: A.tenantId,
        name: 'off',
        priority: 1,
        conditions: {},
        targetProvider: 'gemini',
        targetModel: 'gemini-1.5-pro',
        isActive: false,
      });
      await createRule(t.prisma, {
        tenantId: A.tenantId,
        name: 'big',
        priority: 2,
        conditions: { max_tokens_gt: 0 },
        targetProvider: 'gemini',
        targetModel: 'gemini-1.5-pro',
      });
      await createRule(t.prisma, {
        tenantId: A.tenantId,
        name: 'small',
        priority: 3,
        conditions: { max_tokens_lt: 1000000 },
        targetProvider: 'gemini',
        targetModel: 'gemini-1.5-pro',
      });
      await createRule(t.prisma, {
        tenantId: B.tenantId,
        name: 'b-all',
        priority: 0,
        conditions: {},
        targetProvider: 'gemini',
        targetModel: 'gemini-1.5-pro',
      });
      await createRule(t.prisma, {
        tenantId: A.tenantId,
        name: 'claude-only',
        priority: 4,
        conditions: { model_pattern: 'claude-*' },
        targetProvider: 'gemini',
        targetModel: 'gemini-1.5-pro',
      });
      const out = await route(await mcp(A.apiKey), { model: 'gpt-4o' });
      expect(out).toMatchObject({
        provider: 'openai',
        model: 'gpt-4o',
        step: 'exact_model',
        rule: null,
      });
    });

    it('step exact_model and step model_prefix', async () => {
      const client = await mcp(A.apiKey);
      expect(
        await route(client, { model: 'claude-3-opus-20240229' }),
      ).toMatchObject({
        provider: 'anthropic',
        model: 'claude-3-opus-20240229',
        step: 'exact_model',
        rule: null,
      });
      expect(await route(client, { model: 'gpt-5-preview' })).toMatchObject({
        provider: 'openai',
        model: 'gpt-5-preview',
        step: 'model_prefix',
        rule: null,
      });
      expect(await route(client, { model: 'gemini-9-ultra' })).toMatchObject({
        provider: 'gemini',
        model: 'gemini-9-ultra',
        step: 'model_prefix',
        rule: null,
      });
    });

    it("step fallback: the tenant's first active provider config", async () => {
      const out = await route(await mcp(A.apiKey), { model: 'llama-3-70b' });
      expect(out).toMatchObject({
        provider: 'mock',
        model: 'llama-3-70b',
        step: 'fallback',
        rule: null,
      });
    });

    it('no_route when nothing resolves (no active provider config)', async () => {
      const id = await createTenant(t.prisma, { slug: 'mcp-noroute' });
      await addProviderConfig(t.prisma, id, 'openai', false);
      const key = await createApiKey(t.prisma, id);
      const client = await mcp(key.apiKey);
      expectToolError(
        await call(client, 'simulate_route', { model: 'llama-3-70b' }),
        'no_route',
      );
      // A known model still resolves without any provider config.
      expect(await route(client, { model: 'gpt-4o' })).toMatchObject({
        step: 'exact_model',
      });
    });

    it('validates model 1..100, provider <= 50 and tag <= 100 characters', async () => {
      const client = await mcp(A.apiKey);
      for (const args of [
        {},
        { model: '' },
        { model: 'm'.repeat(101) },
        { model: 42 },
        { model: 'gpt-4o', provider: 'p'.repeat(51) },
        { model: 'gpt-4o', tag: 't'.repeat(101) },
      ]) {
        const out = await call(client, 'simulate_route', args);
        if (out.kind !== 'tool_error' || out.code !== 'invalid_input') {
          throw new Error(
            `${JSON.stringify(args).slice(0, 80)}: ${describeOutcome(out)}`,
          );
        }
      }
      expect(
        await route(client, {
          model: 'm'.repeat(100),
          provider: 'p'.repeat(50),
          tag: 't'.repeat(100),
        }),
      ).toMatchObject({ step: 'header' });
    });

    it('has no side effects: no DB rows, Redis keys, jobs or budget changes besides its own audit rows', async () => {
      await createRule(t.prisma, {
        tenantId: A.tenantId,
        name: 'a-gpt',
        priority: 10,
        conditions: { model_pattern: 'gpt-*' },
        targetProvider: 'anthropic',
        targetModel: 'claude-3-5-haiku-20241022',
      });
      const client = await mcp(A.apiKey);
      expectOk(await call(client, 'check_budget')); // warm the auth cache first
      await t.drainQueues();
      const before = await snapshot();
      const auditBefore = await auditCount(t.prisma);

      const sims: Json[] = [
        { model: 'gpt-4o' },
        { model: 'mock-small', provider: 'mock' },
        { model: 'mock-small' },
        { model: 'claude-3-opus-20240229', tag: 'x' },
        { model: 'llama-3-70b' },
      ];
      for (const args of sims)
        expectOk(await call(client, 'simulate_route', args));
      await t.drainQueues();

      expect(await snapshot()).toEqual(before);
      expect(await auditCount(t.prisma)).toBe(auditBefore + sims.length);
      expect(await scanKeys(t.redis, 'ratelimit:*')).toEqual([]);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Tenant isolation. "No tool accepts a tenant id, API key id or any other
  // identity argument. Input schemas are strict: unknown keys are rejected
  // with invalid_input." "Every query is scoped by AuthContext.tenantId."
  // ═══════════════════════════════════════════════════════════════════════════

  describe('tenant isolation and strict input', () => {
    const validArgs: Record<ToolName, Json> = {
      get_usage: {},
      get_cost_breakdown: {},
      check_budget: {},
      simulate_route: { model: 'gpt-4o' },
      list_routing_rules: {},
      set_budget: { monthlyBudgetUsd: 50 },
    };

    it.each([...TOOL_NAMES])(
      '%s rejects identity arguments and unknown keys with invalid_input',
      async (tool) => {
        // A scoped key, so a non-strict set_budget would otherwise succeed.
        const key = await createApiKey(
          t.prisma,
          A.tenantId,
          tool === 'set_budget' ? { scopes: ['budget:write'] } : {},
        );
        const client = await mcp(key.apiKey);
        const variants: Json[] = [
          { tenantId: B.tenantId },
          { tenant_id: B.tenantId },
          { apiKeyId: B.apiKeyId },
          { api_key_id: B.apiKeyId },
          { tenantId: A.tenantId },
          { unexpected: 1 },
        ];
        for (const extra of variants) {
          const out = await call(client, tool, {
            ...validArgs[tool],
            ...extra,
          });
          if (out.kind !== 'tool_error' || out.code !== 'invalid_input') {
            throw new Error(
              `${tool} ${JSON.stringify(extra)}: ${describeOutcome(out)}`,
            );
          }
        }
        expect(await tenantBudget(t.prisma, A.tenantId)).toBeNull();
        expect(await tenantBudget(t.prisma, B.tenantId)).toBe(777);
        const rows = await auditRows(t.prisma, A.tenantId);
        expect(rows.map((r) => [r.tool, r.outcome, r.error_code])).toEqual(
          variants.map(() => [tool, 'error', 'invalid_input']),
        );
        expect(await auditRows(t.prisma, B.tenantId)).toEqual([]);
      },
    );

    it("tenant A's key never sees tenant B's usage, cost, cache or budget", async () => {
      const client = await mcp(A.apiKey);
      const gemini = await ok<UsageOut>(client, 'get_usage', {
        provider: 'gemini',
      });
      expect(gemini.totals.requests).toBe(0);
      expect(gemini.series).toEqual([]);
      const openai = await ok<UsageOut>(client, 'get_usage', {
        provider: 'openai',
        from: D0,
        to: D0,
      });
      expect(openai.totals.requests).toBe(3);

      const cost = await ok<CostOut>(client, 'get_cost_breakdown');
      expect(cost.groups.map((g) => g.key)).not.toContain('gemini');
      expect(cost.totalCostUsd).toBeCloseTo(1.76, 6);
      expect(cost.cache.hits).toBe(3);

      const budget = await ok<BudgetOut>(client, 'check_budget');
      expect(budget.status).toBe('no_budget');
      expect(budget.monthlyBudgetUsd).toBeNull();
    });

    it("tenant B's key sees exactly tenant B's data (isolation is scoping, not emptiness)", async () => {
      const client = await mcp(B.apiKey);
      const usage = await ok<UsageOut>(client, 'get_usage');
      expect(usage.totals.requests).toBe(1055);
      expect(usage.totals.costUsd).toBeCloseTo(555, 6);
      const budget = await ok<BudgetOut>(client, 'check_budget');
      expect(budget.monthlyBudgetUsd).toBe(777);
    });

    it('SQL-shaped filter values are data, not SQL', async () => {
      const client = await mcp(A.apiKey);
      for (const args of [
        { provider: "' OR '1'='1" },
        { model: "x'; DROP TABLE tenants; --" },
        { provider: 'openai\' OR "tenantId" IS NOT NULL --' },
      ]) {
        const out = await ok<UsageOut>(client, 'get_usage', args);
        expect(out.totals.requests).toBe(0);
      }
      expect(await t.prisma.tenant.count()).toBe(2);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // set_budget (guarded write, two-step).
  // ═══════════════════════════════════════════════════════════════════════════

  describe('set_budget', () => {
    /** Tenant with budget 100 and 5 USD spent this month, plus a writer key. */
    async function writerTenant(
      slug = 'mcp-writer',
      budget: string | null = '100',
      spend = '5',
    ): Promise<{ tenantId: string; key: SeededKey; client: Client }> {
      const { tenantId, key } = await budgetTenant(slug, budget, spend, {
        scopes: ['budget:write'],
      });
      return { tenantId, key, client: await mcp(key.apiKey) };
    }

    async function writerKey(
      tenantId: string,
    ): Promise<{ key: SeededKey; client: Client }> {
      const key = await createApiKey(t.prisma, tenantId, {
        scopes: ['budget:write'],
      });
      return { key, client: await mcp(key.apiKey) };
    }

    it('harness precondition: the app under test has the known test secret', () => {
      // Token forging below relies on it (see helpers/mcp-env.ts).
      expect(t.app.get(ConfigService).get('MCP_CONFIRM_SECRET')).toBe(
        TEST_MCP_CONFIRM_SECRET,
      );
    });

    async function dryRun(
      client: Client,
      amount: number | null,
    ): Promise<DryRunOut> {
      const out = await ok<DryRunOut>(client, 'set_budget', {
        monthlyBudgetUsd: amount,
      });
      expect(out.applied).toBe(false);
      return out;
    }

    async function confirm(
      client: Client,
      amount: number | null,
      token: string,
    ): Promise<ToolOutcome> {
      return call(client, 'set_budget', {
        monthlyBudgetUsd: amount,
        confirmToken: token,
      });
    }

    /** sig = base64url(HMAC-SHA256(secret_utf8, payloadB64)), exactly. */
    function expectContractSignature(token: string): void {
      const [p, sig] = splitToken(token);
      expect(sig).toBe(contractSig(p, TEST_MCP_CONFIRM_SECRET));
    }

    function payload(
      over: Json & { tenantId: string; apiKeyId: string },
    ): Json {
      return {
        v: 1,
        proposed: 300,
        previous: 100,
        nonce: randomUUID(),
        exp: Math.floor(Date.now() / 1000) + 300,
        ...over,
      };
    }

    function expectNoToken(out: ToolOutcome): void {
      const raw = JSON.stringify(out);
      expect(raw).not.toContain('confirmToken"');
      expect(raw).not.toMatch(TOKEN_LIKE_RE);
    }

    it('dry run previews the change, returns a signed 5-minute token and writes only its audit row', async () => {
      const { tenantId, key, client } = await writerTenant();
      await t.drainQueues();
      const before = await snapshot();
      const startS = Math.floor(Date.now() / 1000);

      const out = await dryRun(client, 250);
      expect(out).toMatchObject({
        applied: false,
        currentMonthlyBudgetUsd: 100,
        proposedMonthlyBudgetUsd: 250,
        projectedStatus: 'ok',
      });
      expect(out.monthToDateSpendUsd).toBeCloseTo(5, 6);
      expect(out.expiresAt).toMatch(ISO_DATETIME_RE);

      const p = decodePayload(out.confirmToken);
      expect(p).toMatchObject({
        v: 1,
        tenantId,
        apiKeyId: key.apiKeyId,
        proposed: 250,
        previous: 100,
      });
      expect(p.nonce).toMatch(UUID_RE);
      expect(p.exp).toBeGreaterThanOrEqual(startS + 295);
      expect(p.exp).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 305);
      expect(Math.abs(Date.parse(out.expiresAt) - p.exp * 1000)).toBeLessThan(
        2000,
      );
      expectContractSignature(out.confirmToken);

      await t.drainQueues();
      expect(await snapshot()).toEqual(before);
      expect(
        await scanKeys(t.redis, `tenant:${tenantId}:mcp:confirm:*`),
      ).toEqual([]);
      const rows = await auditRows(t.prisma, tenantId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tool: 'set_budget',
        outcome: 'ok',
        error_code: null,
        api_key_id: key.apiKeyId,
      });
      expect(rows[0].args['monthlyBudgetUsd']).toBe(250);
    });

    it('dry run projects the status of the proposed budget', async () => {
      const { client } = await writerTenant();
      const cases: Array<[number | null, string]> = [
        [250, 'ok'],
        [6, 'warning'],
        [5, 'exceeded'],
        [4, 'exceeded'],
        [null, 'no_budget'],
      ];
      for (const [amount, status] of cases) {
        const out = await dryRun(client, amount);
        expect({ amount, status: out.projectedStatus }).toEqual({
          amount,
          status,
        });
        expect(out.proposedMonthlyBudgetUsd).toBe(amount);
      }
    });

    it('confirm applies the budget, returns the audit id and burns the nonce', async () => {
      const { tenantId, client } = await writerTenant();
      const dry = await dryRun(client, 250);
      const out = shape<ConfirmOut>(
        expectOk(await confirm(client, 250, dry.confirmToken)),
      );
      expect(out).toMatchObject({
        applied: true,
        previousMonthlyBudgetUsd: 100,
        currentMonthlyBudgetUsd: 250,
      });
      expect(out.auditId).toMatch(UUID_RE);
      expect(await tenantBudget(t.prisma, tenantId)).toBe(250);

      const row = (await auditRows(t.prisma, tenantId)).find(
        (r) => r.id === out.auditId,
      );
      expect(row).toMatchObject({ tool: 'set_budget', outcome: 'ok' });
      expect(row?.args['confirmToken']).toBe('[redacted]');

      const nonce = decodePayload(dry.confirmToken).nonce;
      const ttl = await t.redis.ttl(`tenant:${tenantId}:mcp:confirm:${nonce}`);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(600);

      expect(
        (await ok<BudgetOut>(client, 'check_budget')).monthlyBudgetUsd,
      ).toBe(250);
    });

    it('raising the budget clears budget:exceeded and the gateway serves the tenant again', async () => {
      const seeded = await seedMockTenant(t.prisma, 'mcp-enforced');
      await seedMockPricesAndDefaultCard(t.prisma);
      await t.prisma.$executeRawUnsafe(
        `UPDATE api_keys SET scopes = ARRAY['budget:write']::text[] WHERE id = $1::uuid`,
        seeded.apiKeyId,
      );
      await t.prisma.tenant.update({
        where: { id: seeded.tenantId },
        data: { monthlyBudgetUsd: 10 },
      });
      await seedUsageDaily(t.prisma, [
        {
          tenantId: seeded.tenantId,
          provider: 'mock',
          model: 'mock-small',
          date: D0,
          requests: 1,
          promptTokens: 1,
          completionTokens: 1,
          costUsd: '12',
        },
      ]);
      const flag = `tenant:${seeded.tenantId}:budget:exceeded`;
      await t.redis.set(flag, '1', 'EX', 3600);

      const chat = () =>
        request(t.server)
          .post('/v1/chat/completions')
          .set('Authorization', `Bearer ${seeded.apiKey}`)
          .send({
            model: 'mock-small',
            messages: [{ role: 'user', content: `hi ${randomUUID()}` }],
            max_tokens: 5,
          });

      // The proxy's existing budget block (RateLimitGuard): 402
      // budget_exceeded. The contract does not change the hot path.
      const blocked = await chat();
      expect(blocked.status).toBe(402);
      expect(JSON.stringify(blocked.body)).toContain('budget_exceeded');

      const client = await mcp(seeded.apiKey);
      const dry = await dryRun(client, 50);
      expect(dry.projectedStatus).toBe('ok');
      expectOk(await confirm(client, 50, dry.confirmToken));

      expect(await t.redis.exists(flag)).toBe(0);
      expect((await chat()).status).toBe(200);
      await t.drainQueues();
      expect(await tenantBudget(t.prisma, seeded.tenantId)).toBe(50);
    });

    it('lowering the budget below month-to-date spend sets budget:exceeded at once; a lowered budget still above spend does not', async () => {
      const seeded = await seedMockTenant(t.prisma, 'mcp-lowered');
      await seedMockPricesAndDefaultCard(t.prisma);
      await t.prisma.$executeRawUnsafe(
        `UPDATE api_keys SET scopes = ARRAY['budget:write']::text[] WHERE id = $1::uuid`,
        seeded.apiKeyId,
      );
      await t.prisma.tenant.update({
        where: { id: seeded.tenantId },
        data: { monthlyBudgetUsd: 100 },
      });
      await seedUsageDaily(t.prisma, [
        {
          tenantId: seeded.tenantId,
          provider: 'mock',
          model: 'mock-small',
          date: D0,
          requests: 1,
          promptTokens: 1,
          completionTokens: 1,
          costUsd: '12',
        },
      ]);
      const flag = `tenant:${seeded.tenantId}:budget:exceeded`;
      const chat = () =>
        request(t.server)
          .post('/v1/chat/completions')
          .set('Authorization', `Bearer ${seeded.apiKey}`)
          .send({
            model: 'mock-small',
            messages: [{ role: 'user', content: `hi ${randomUUID()}` }],
            max_tokens: 5,
          });
      const client = await mcp(seeded.apiKey);

      // 100 -> 50: still above the 12 spent, so no flag.
      const dry50 = await dryRun(client, 50);
      expectOk(await confirm(client, 50, dry50.confirmToken));
      expect(await t.redis.exists(flag)).toBe(0);

      // 50 -> 10: below the 12 spent; enforcement must see it immediately,
      // without waiting for the next usage job.
      const dry10 = await dryRun(client, 10);
      expect(dry10.projectedStatus).toBe('exceeded');
      expectOk(await confirm(client, 10, dry10.confirmToken));
      expect(await t.redis.exists(flag)).toBe(1);
      const blocked = await chat();
      expect(blocked.status).toBe(402); // RateLimitGuard's budget block
      expect(JSON.stringify(blocked.body)).toContain('budget_exceeded');
      await t.drainQueues();
    });

    it('the scope is read from the DB at call time: revoking budget:write applies to the very next call', async () => {
      const { tenantId, key, client } = await writerTenant();
      const dry = await dryRun(client, 250); // auth context is now cached
      await t.prisma.$executeRawUnsafe(
        `UPDATE api_keys SET scopes = '{}'::text[] WHERE id = $1::uuid`,
        key.apiKeyId,
      );
      expectToolError(
        await call(client, 'set_budget', { monthlyBudgetUsd: 250 }),
        'forbidden',
      );
      expectToolError(
        await confirm(client, 250, dry.confirmToken),
        'forbidden',
      );
      expect(await tenantBudget(t.prisma, tenantId)).toBe(100);
    });

    it('null clears the budget', async () => {
      const { tenantId, client } = await writerTenant();
      const dry = await dryRun(client, null);
      expect(dry).toMatchObject({
        currentMonthlyBudgetUsd: 100,
        proposedMonthlyBudgetUsd: null,
        projectedStatus: 'no_budget',
      });
      expect(decodePayload(dry.confirmToken)).toMatchObject({
        proposed: null,
        previous: 100,
      });
      const out = shape<ConfirmOut>(
        expectOk(await confirm(client, null, dry.confirmToken)),
      );
      expect(out).toMatchObject({
        applied: true,
        previousMonthlyBudgetUsd: 100,
        currentMonthlyBudgetUsd: null,
      });
      expect(await tenantBudget(t.prisma, tenantId)).toBeNull();
      expect((await ok<BudgetOut>(client, 'check_budget')).status).toBe(
        'no_budget',
      );
    });

    it('sets a budget on a tenant that had none (previous null)', async () => {
      const { tenantId, client } = await writerTenant('mcp-from-null', null);
      const dry = await dryRun(client, 20);
      expect(dry.currentMonthlyBudgetUsd).toBeNull();
      const out = shape<ConfirmOut>(
        expectOk(await confirm(client, 20, dry.confirmToken)),
      );
      expect(out).toMatchObject({
        previousMonthlyBudgetUsd: null,
        currentMonthlyBudgetUsd: 20,
      });
      expect(await tenantBudget(t.prisma, tenantId)).toBe(20);
    });

    it('accepts every value in (0, 999999.9999] with up to 4 decimals, stored exactly', async () => {
      const { tenantId, client } = await writerTenant();
      for (const amount of [0.0001, 999999.9999, 1234.5678, 0.3]) {
        expect((await dryRun(client, amount)).proposedMonthlyBudgetUsd).toBe(
          amount,
        );
      }
      // 12.3456 * 10000 is not an integer in binary floating point.
      const dry = await dryRun(client, 12.3456);
      expectOk(await confirm(client, 12.3456, dry.confirmToken));
      const [{ v }] = await t.prisma.$queryRawUnsafe<Array<{ v: string }>>(
        `SELECT "monthlyBudgetUsd"::text AS v FROM tenants WHERE id = $1::uuid`,
        tenantId,
      );
      expect(v).toBe('12.3456');
    });

    it('rejects out-of-range, over-precise and non-numeric amounts and oversized tokens with invalid_input', async () => {
      const { tenantId, client } = await writerTenant();
      const bad: Json[] = [
        { monthlyBudgetUsd: 0 },
        { monthlyBudgetUsd: -1 },
        { monthlyBudgetUsd: -0.0001 },
        { monthlyBudgetUsd: 1000000 },
        { monthlyBudgetUsd: 999999.99991 },
        { monthlyBudgetUsd: 1.00001 },
        { monthlyBudgetUsd: 12.34567 },
        { monthlyBudgetUsd: '100' },
        { monthlyBudgetUsd: true },
        { monthlyBudgetUsd: {} },
        {},
        { monthlyBudgetUsd: 100, confirmToken: 'x'.repeat(2049) },
        { monthlyBudgetUsd: 100, confirmToken: 12345 },
      ];
      for (const args of bad) {
        const out = await call(client, 'set_budget', args);
        if (out.kind !== 'tool_error' || out.code !== 'invalid_input') {
          throw new Error(
            `${JSON.stringify(args).slice(0, 80)}: ${describeOutcome(out)}`,
          );
        }
        expectNoToken(out);
      }
      expect(await tenantBudget(t.prisma, tenantId)).toBe(100);
    });

    it('a key without budget:write is forbidden on both steps and never receives a token', async () => {
      const { tenantId, client: writer } = await writerTenant();
      const dry = await dryRun(writer, 250);
      for (const scopes of [[], ['budget:read'], ['BUDGET:WRITE']]) {
        const key = await createApiKey(t.prisma, tenantId, { scopes });
        const client = await mcp(key.apiKey);
        const step1 = await call(client, 'set_budget', {
          monthlyBudgetUsd: 250,
        });
        expectToolError(step1, 'forbidden');
        expectNoToken(step1);
        expectToolError(
          await confirm(client, 250, dry.confirmToken),
          'forbidden',
        );
      }
      expect(await tenantBudget(t.prisma, tenantId)).toBe(100);
    });

    it('a demo tenant is forbidden on both steps, even with the scope and a validly signed token', async () => {
      const { client: writer } = await writerTenant();
      expectContractSignature((await dryRun(writer, 250)).confirmToken);
      const demoId = await createTenant(t.prisma, {
        slug: 'mcp-demo',
        isDemo: true,
        monthlyBudgetUsd: '100',
      });
      const { key, client } = await writerKey(demoId);
      const step1 = await call(client, 'set_budget', { monthlyBudgetUsd: 250 });
      expectToolError(step1, 'forbidden');
      expectNoToken(step1);
      const forged = signToken(
        payload({
          tenantId: demoId,
          apiKeyId: key.apiKeyId,
          proposed: 250,
          previous: 100,
        }),
        TEST_MCP_CONFIRM_SECRET,
      );
      expectToolError(await confirm(client, 250, forged), 'forbidden');
      expect(await tenantBudget(t.prisma, demoId)).toBe(100);
    });

    it('the admin create-key endpoint accepts scopes from the allowlist only', async () => {
      const { tenantId } = await writerTenant();
      const admin = {
        Authorization: `Bearer ${process.env.ADMIN_SECRET ?? ''}`,
      };
      const created = await request(t.server)
        .post('/api/v1/keys')
        .set(admin)
        .send({ tenant_id: tenantId, scopes: ['budget:write'] });
      expect(created.status).toBe(201);
      const scopedKey = (created.body as { key: string }).key;
      expect(
        (await dryRun(await mcp(scopedKey), 250)).proposedMonthlyBudgetUsd,
      ).toBe(250);

      for (const scopes of [
        ['admin'],
        ['budget:write', 'tenants:write'],
        'budget:write',
      ]) {
        const res = await request(t.server)
          .post('/api/v1/keys')
          .set(admin)
          .send({ tenant_id: tenantId, scopes });
        expect({ scopes, status: res.status }).toEqual({ scopes, status: 400 });
      }

      const plain = await request(t.server)
        .post('/api/v1/keys')
        .set(admin)
        .send({ tenant_id: tenantId });
      expect(plain.status).toBe(201);
      const plainClient = await mcp((plain.body as { key: string }).key);
      expectToolError(
        await call(plainClient, 'set_budget', { monthlyBudgetUsd: 250 }),
        'forbidden',
      );
    });

    // ── Confirm token (contract §Confirm token, steps 1–5) ──────────────────

    it('accepts a token minted from the documented format with the configured secret', async () => {
      const { tenantId, key, client } = await writerTenant();
      expectContractSignature((await dryRun(client, 250)).confirmToken);
      const minted = signToken(
        payload({
          tenantId,
          apiKeyId: key.apiKeyId,
          proposed: 300,
          previous: 100,
        }),
        TEST_MCP_CONFIRM_SECRET,
      );
      expect(
        shape<ConfirmOut>(expectOk(await confirm(client, 300, minted))),
      ).toMatchObject({
        applied: true,
        previousMonthlyBudgetUsd: 100,
        currentMonthlyBudgetUsd: 300,
      });
    });

    it('step 1: a tampered payload is confirm_invalid', async () => {
      const { tenantId, client } = await writerTenant();
      const dry = await dryRun(client, 250);
      const [, sig] = splitToken(dry.confirmToken);
      const original = decodePayload(dry.confirmToken);
      const reencode = (p: Json): string =>
        `${Buffer.from(JSON.stringify(p), 'utf8').toString('base64url')}.${sig}`;

      expectToolError(
        await confirm(client, 999, reencode({ ...original, proposed: 999 })),
        'confirm_invalid',
      );
      expectToolError(
        await confirm(
          client,
          250,
          reencode({ ...original, exp: original.exp + 3600 }),
        ),
        'confirm_invalid',
      );
      expectToolError(
        await confirm(client, 250, reencode({ ...original, previous: null })),
        'confirm_invalid',
      );
      expect(await tenantBudget(t.prisma, tenantId)).toBe(100);
    });

    it('step 1: a tampered, truncated, extended or empty signature is confirm_invalid (never internal_error)', async () => {
      const { tenantId, client } = await writerTenant();
      const dry = await dryRun(client, 250);
      const [p, sig] = splitToken(dry.confirmToken);
      for (const token of [
        `${p}.${flipChar(sig)}`,
        `${p}.${sig.slice(0, 10)}`,
        `${p}.${sig}AAAA`,
        `${p}.`,
        `${p}.${Buffer.alloc(32).toString('base64url')}`,
        // Not base64url at all, of the right length and of another length.
        `${p}.${'*'.repeat(sig.length)}`,
        `${p}.${sig.slice(0, -2)}==`,
        `${p}.%%%`,
      ]) {
        const out = await confirm(client, 250, token);
        if (out.kind !== 'tool_error' || out.code !== 'confirm_invalid') {
          throw new Error(`token ${token}: ${describeOutcome(out)}`);
        }
      }
      expect(await tenantBudget(t.prisma, tenantId)).toBe(100);
      // The untampered token still works: failed verifications burn nothing.
      expectOk(await confirm(client, 250, dry.confirmToken));
    });

    it('step 1: garbage and malformed-but-signed payloads are confirm_invalid', async () => {
      const { tenantId, client } = await writerTenant();
      expectContractSignature((await dryRun(client, 250)).confirmToken);
      const tokens = [
        'garbage',
        'a.b',
        'a.b.c',
        '.',
        '..',
        '%%%.%%%',
        signRaw(
          Buffer.from('not json at all', 'utf8'),
          TEST_MCP_CONFIRM_SECRET,
        ),
        signRaw(Buffer.from('[1,2,3]', 'utf8'), TEST_MCP_CONFIRM_SECRET),
        signRaw(Buffer.from('null', 'utf8'), TEST_MCP_CONFIRM_SECRET),
      ];
      for (const token of tokens) {
        const out = await confirm(client, 250, token);
        if (out.kind !== 'tool_error' || out.code !== 'confirm_invalid') {
          throw new Error(`token ${token}: ${describeOutcome(out)}`);
        }
      }
      expect(await tenantBudget(t.prisma, tenantId)).toBe(100);
    });

    it('step 1: a token signed with another secret is confirm_invalid', async () => {
      const { tenantId, key, client } = await writerTenant();
      expectContractSignature((await dryRun(client, 250)).confirmToken);
      const p = payload({
        tenantId,
        apiKeyId: key.apiKeyId,
        proposed: 300,
        previous: 100,
      });
      expectToolError(
        await confirm(client, 300, signToken(p, OTHER_SECRET)),
        'confirm_invalid',
      );
      // Right secret, but HMAC over the JSON bytes instead of payloadB64.
      expectToolError(
        await confirm(
          client,
          300,
          signTokenOverJsonBytes(p, TEST_MCP_CONFIRM_SECRET),
        ),
        'confirm_invalid',
      );
      expect(await tenantBudget(t.prisma, tenantId)).toBe(100);
    });

    it('step 2: an expired token is confirm_expired', async () => {
      const { tenantId, key, client } = await writerTenant();
      expectContractSignature((await dryRun(client, 250)).confirmToken);
      const now = Math.floor(Date.now() / 1000);
      for (const exp of [now - 5, now - 3600]) {
        const expired = signToken(
          payload({
            tenantId,
            apiKeyId: key.apiKeyId,
            proposed: 300,
            previous: 100,
            exp,
          }),
          TEST_MCP_CONFIRM_SECRET,
        );
        expectToolError(await confirm(client, 300, expired), 'confirm_expired');
      }
      expect(await tenantBudget(t.prisma, tenantId)).toBe(100);
    });

    it('verification order: signature before expiry, expiry before identity', async () => {
      const { tenantId, key, client } = await writerTenant();
      expectContractSignature((await dryRun(client, 250)).confirmToken);
      const exp = Math.floor(Date.now() / 1000) - 60;
      const expiredBadSig = signToken(
        payload({
          tenantId,
          apiKeyId: key.apiKeyId,
          proposed: 300,
          previous: 100,
          exp,
        }),
        OTHER_SECRET,
      );
      expectToolError(
        await confirm(client, 300, expiredBadSig),
        'confirm_invalid',
      );
      const expiredOtherTenant = signToken(
        payload({
          tenantId: B.tenantId,
          apiKeyId: B.apiKeyId,
          proposed: 300,
          previous: 777,
          exp,
        }),
        TEST_MCP_CONFIRM_SECRET,
      );
      expectToolError(
        await confirm(client, 300, expiredOtherTenant),
        'confirm_expired',
      );
    });

    it("step 3: another tenant's token is confirm_invalid and changes neither tenant", async () => {
      const { tenantId, client } = await writerTenant();
      const { client: bWriter } = await writerKey(B.tenantId);
      const bDry = await dryRun(bWriter, 250);
      expectToolError(
        await confirm(client, 250, bDry.confirmToken),
        'confirm_invalid',
      );
      expect(await tenantBudget(t.prisma, tenantId)).toBe(100);
      expect(await tenantBudget(t.prisma, B.tenantId)).toBe(777);
    });

    it("step 3: another key's token on the same tenant is confirm_invalid", async () => {
      const { tenantId, client } = await writerTenant();
      const { client: other } = await writerKey(tenantId);
      const dry = await dryRun(client, 250);
      expectToolError(
        await confirm(other, 250, dry.confirmToken),
        'confirm_invalid',
      );
      expect(await tenantBudget(t.prisma, tenantId)).toBe(100);
    });

    it('step 3: a different amount than previewed is confirm_invalid and does not burn the token', async () => {
      const { tenantId, client } = await writerTenant();
      const dry = await dryRun(client, 250);
      expectToolError(
        await confirm(client, 251, dry.confirmToken),
        'confirm_invalid',
      );
      expectToolError(
        await confirm(client, null, dry.confirmToken),
        'confirm_invalid',
      );
      expect(await tenantBudget(t.prisma, tenantId)).toBe(100);
      expectOk(await confirm(client, 250, dry.confirmToken));
      expect(await tenantBudget(t.prisma, tenantId)).toBe(250);
    });

    it('step 4: reusing a token is confirm_replayed', async () => {
      const { tenantId, client } = await writerTenant();
      const dry = await dryRun(client, 250);
      expectOk(await confirm(client, 250, dry.confirmToken));
      expectToolError(
        await confirm(client, 250, dry.confirmToken),
        'confirm_replayed',
      );
      expect(await tenantBudget(t.prisma, tenantId)).toBe(250);
    });

    it('step 5: a budget changed after the dry run is budget_changed and stays untouched; the token is then spent', async () => {
      const { tenantId, client } = await writerTenant();
      const dry = await dryRun(client, 250);
      const patched = await request(t.server)
        .patch(`/api/v1/tenants/${tenantId}`)
        .set('Authorization', `Bearer ${process.env.ADMIN_SECRET ?? ''}`)
        .send({ monthly_budget_usd: 150 });
      expect(patched.status).toBe(200);

      expectToolError(
        await confirm(client, 250, dry.confirmToken),
        'budget_changed',
      );
      expect(await tenantBudget(t.prisma, tenantId)).toBe(150);
      // Step 4 ran before step 5, so the nonce is used.
      expectToolError(
        await confirm(client, 250, dry.confirmToken),
        'confirm_replayed',
      );
      expect(await tenantBudget(t.prisma, tenantId)).toBe(150);
    });

    it('step 5: a budget set after a dry run from null is budget_changed', async () => {
      const { tenantId, client } = await writerTenant('mcp-null-race', null);
      const dry = await dryRun(client, 20);
      await t.prisma.tenant.update({
        where: { id: tenantId },
        data: { monthlyBudgetUsd: 5 },
      });
      expectToolError(
        await confirm(client, 20, dry.confirmToken),
        'budget_changed',
      );
      expect(await tenantBudget(t.prisma, tenantId)).toBe(5);
    });

    it('two concurrent confirms with the same token: exactly one applies, the other is confirm_replayed', async () => {
      const { tenantId, key, client } = await writerTenant();
      const second = await mcp(key.apiKey);
      const dry = await dryRun(client, 250);
      const outs = await Promise.all([
        confirm(client, 250, dry.confirmToken),
        confirm(second, 250, dry.confirmToken),
      ]);
      const applied = outs.filter((o) => o.kind === 'ok');
      const rejected = outs.filter((o) => o.kind !== 'ok');
      expect(applied).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expectToolError(rejected[0], 'confirm_replayed');
      expect(await tenantBudget(t.prisma, tenantId)).toBe(250);
      const rows = (await auditRows(t.prisma, tenantId)).filter(
        (r) => r.args['confirmToken'] !== undefined,
      );
      expect(rows.map((r) => r.outcome).sort()).toEqual(['error', 'ok']);
    });

    it('two concurrent confirms of different previews: exactly one applies, the other is budget_changed', async () => {
      const { tenantId, key, client } = await writerTenant();
      const second = await mcp(key.apiKey);
      const dry200 = await dryRun(client, 200);
      const dry300 = await dryRun(client, 300);
      const outs = await Promise.all([
        confirm(client, 200, dry200.confirmToken),
        confirm(second, 300, dry300.confirmToken),
      ]);
      const winners = outs.filter((o) => o.kind === 'ok');
      expect(winners).toHaveLength(1);
      const loser = outs.find((o) => o.kind !== 'ok');
      expectToolError(loser as ToolOutcome, 'budget_changed');
      const won = shape<ConfirmOut>(
        (winners[0] as { structured: Json }).structured,
      );
      expect(won.previousMonthlyBudgetUsd).toBe(100);
      expect(await tenantBudget(t.prisma, tenantId)).toBe(
        won.currentMonthlyBudgetUsd,
      );
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Audit log. "Exactly one row per authenticated tools/call, including
  // invalid input, forbidden, rate-limited and errored calls"; "confirmToken
  // is replaced with "[redacted]", and strings are truncated to 256
  // characters"; "Append-only: a DB trigger rejects UPDATE, and rejects DELETE
  // except through ... demo purge path" (amended: the demo purge path only); "Fail closed".
  // ═══════════════════════════════════════════════════════════════════════════

  describe('audit log (mcp_tool_calls)', () => {
    it('writes exactly one row per tools/call with tool, outcome, error code, key and duration', async () => {
      const id = await createTenant(t.prisma, { slug: 'mcp-audit' }); // no provider config
      const key = await createApiKey(t.prisma, id);
      const client = await mcp(key.apiKey);
      await client.listTools(); // tools/list is not a tool call
      const started = Date.now();

      expectOk(await call(client, 'check_budget'));
      expectToolError(
        await call(client, 'get_usage', { from: D0, to: D5 }),
        'invalid_input',
      );
      expectToolError(
        await call(client, 'set_budget', { monthlyBudgetUsd: 10 }),
        'forbidden',
      );
      expectToolError(
        await call(client, 'simulate_route', { model: 'llama-3-70b' }),
        'no_route',
      );

      const rows = await auditRows(t.prisma, id);
      expect(rows.map((r) => [r.tool, r.outcome, r.error_code])).toEqual([
        ['check_budget', 'ok', null],
        ['get_usage', 'error', 'invalid_input'],
        ['set_budget', 'error', 'forbidden'],
        ['simulate_route', 'error', 'no_route'],
      ]);
      for (const row of rows) {
        expect(row.tenant_id).toBe(id);
        expect(row.api_key_id).toBe(key.apiKeyId);
        expect(row.id).toMatch(UUID_RE);
        expect(Number.isInteger(row.duration_ms)).toBe(true);
        expect(row.duration_ms).toBeGreaterThanOrEqual(0);
        expect(row.created_at.getTime()).toBeGreaterThanOrEqual(started - 5000);
      }
      expect(rows[0].args).toEqual({});
      expect(rows[1].args).toEqual({ from: D0, to: D5 });
      expect(await auditCount(t.prisma)).toBe(4);
    });

    it('stores confirmToken as "[redacted]" and never the raw token', async () => {
      const key = await createApiKey(t.prisma, B.tenantId, {
        scopes: ['budget:write'],
      });
      const client = await mcp(key.apiKey);
      const dry = shape<DryRunOut>(
        expectOk(await call(client, 'set_budget', { monthlyBudgetUsd: 800 })),
      );
      const garbage = `bad.${'z'.repeat(1500)}`;
      expectToolError(
        await call(client, 'set_budget', {
          monthlyBudgetUsd: 800,
          confirmToken: garbage,
        }),
        'confirm_invalid',
      );
      expectOk(
        await call(client, 'set_budget', {
          monthlyBudgetUsd: 800,
          confirmToken: dry.confirmToken,
        }),
      );

      const rows = await auditRows(t.prisma, B.tenantId);
      expect(rows.map((r) => r.args['confirmToken'])).toEqual([
        undefined,
        '[redacted]',
        '[redacted]',
      ]);
      for (const secret of [
        dry.confirmToken,
        splitToken(dry.confirmToken)[1],
        'z'.repeat(100),
      ]) {
        const [{ n }] = await t.prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
          `SELECT count(*)::bigint AS n FROM mcp_tool_calls WHERE strpos(args::text, $1) > 0`,
          secret,
        );
        expect(Number(n)).toBe(0);
      }
    });

    it('truncates long string arguments to 256 characters, even on invalid input', async () => {
      const client = await mcp(A.apiKey);
      expectToolError(
        await call(client, 'get_usage', { provider: 'p'.repeat(300) }),
        'invalid_input',
      );
      expectToolError(
        await call(client, 'simulate_route', { model: 'm'.repeat(5000) }),
        'invalid_input',
      );
      const rows = await auditRows(t.prisma, A.tenantId);
      const provider = String(rows[0].args['provider']);
      const model = String(rows[1].args['model']);
      for (const [value, ch] of [
        [provider, 'p'],
        [model, 'm'],
      ] as const) {
        expect(value.length).toBeLessThanOrEqual(256);
        expect(value.startsWith(ch.repeat(200))).toBe(true);
      }
    });

    it('rejects UPDATE of any audit row', async () => {
      const client = await mcp(A.apiKey);
      expectToolError(
        await call(client, 'get_usage', { from: D0, to: D5 }),
        'invalid_input',
      );
      const [row] = await auditRows(t.prisma, A.tenantId);
      for (const sql of [
        `UPDATE mcp_tool_calls SET outcome = 'ok', error_code = NULL WHERE id = $1::uuid`,
        `UPDATE mcp_tool_calls SET args = '{}'::jsonb WHERE id = $1::uuid`,
        `UPDATE mcp_tool_calls SET tenant_id = '${B.tenantId}'::uuid WHERE id = $1::uuid`,
      ]) {
        await expect(t.prisma.$executeRawUnsafe(sql, row.id)).rejects.toThrow();
      }
      expect((await auditRows(t.prisma, A.tenantId))[0]).toEqual(row);
    });

    it('rejects a plain DELETE, and a DELETE under a forged purge setting for a real tenant', async () => {
      const client = await mcp(A.apiKey);
      expectOk(await call(client, 'check_budget'));
      await expect(
        t.prisma.$executeRawUnsafe(
          `DELETE FROM mcp_tool_calls WHERE tenant_id = $1::uuid`,
          A.tenantId,
        ),
      ).rejects.toThrow();
      await expect(
        t.prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(
            `SELECT set_config('llmgw.demo_purge_tenant', $1, true)`,
            A.tenantId,
          );
          await tx.$executeRawUnsafe(
            `DELETE FROM mcp_tool_calls WHERE tenant_id = $1::uuid`,
            A.tenantId,
          );
        }),
      ).rejects.toThrow();
      expect(await auditRows(t.prisma, A.tenantId)).toHaveLength(1);
    });

    it("demo_purge_tenant() removes a demo tenant's audit rows", async () => {
      const demoId = await createTenant(t.prisma, {
        slug: 'mcp-demo-purge',
        isDemo: true,
      });
      const key = await createApiKey(t.prisma, demoId);
      expectOk(await call(await mcp(key.apiKey), 'check_budget'));
      expect(await auditRows(t.prisma, demoId)).toHaveLength(1);
      await t.prisma.$queryRawUnsafe(
        `SELECT demo_purge_tenant($1::uuid)`,
        demoId,
      );
      expect(await auditRows(t.prisma, demoId)).toHaveLength(0);
      expect(await t.prisma.tenant.count({ where: { id: demoId } })).toBe(0);
    });

    it('deleting a real tenant that has audit rows is rejected (only the demo purge may delete them)', async () => {
      const id = await createTenant(t.prisma, { slug: 'mcp-cascade' });
      const key = await createApiKey(t.prisma, id);
      expectOk(await call(await mcp(key.apiKey), 'check_budget'));
      expect(await auditRows(t.prisma, id)).toHaveLength(1);
      await expect(
        t.prisma.$executeRawUnsafe(
          `DELETE FROM tenants WHERE id = $1::uuid`,
          id,
        ),
      ).rejects.toThrow();
      expect(await t.prisma.tenant.count({ where: { id } })).toBe(1);
      expect(await auditRows(t.prisma, id)).toHaveLength(1);
    });

    it('fails closed: a call whose audit insert fails is internal_error, and set_budget rolls back with it', async () => {
      const key = await createApiKey(t.prisma, B.tenantId, {
        scopes: ['budget:write'],
      });
      const client = await mcp(key.apiKey);
      const dry = shape<DryRunOut>(
        expectOk(await call(client, 'set_budget', { monthlyBudgetUsd: 800 })),
      );
      try {
        await t.prisma.$executeRawUnsafe(
          `ALTER TABLE mcp_tool_calls ADD CONSTRAINT mcp_contract_block
             CHECK (tool <> 'check_budget' AND coalesce(args->>'confirmToken', '') <> '[redacted]') NOT VALID`,
        );
        const read = await call(client, 'check_budget');
        const readMsg = expectToolError(read, 'internal_error');
        const write = await call(client, 'set_budget', {
          monthlyBudgetUsd: 800,
          confirmToken: dry.confirmToken,
        });
        const writeMsg = expectToolError(write, 'internal_error');
        for (const text of [
          readMsg,
          writeMsg,
          JSON.stringify(read),
          JSON.stringify(write),
        ]) {
          expect(text).not.toMatch(/mcp_contract_block|mcp_tool_calls|23514/);
        }
      } finally {
        await t.prisma.$executeRawUnsafe(
          `ALTER TABLE mcp_tool_calls DROP CONSTRAINT IF EXISTS mcp_contract_block`,
        );
      }
      // The audit row and the budget update share one transaction.
      expect(await tenantBudget(t.prisma, B.tenantId)).toBe(777);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Rate limit (amended). Every authenticated POST /mcp counts, 60 a minute
  // per API key, under tenant:{id}:mcp:rl:{apiKeyId}. Over the limit,
  // tools/call gets a rate_limited tool error, audited with tool =
  // params.name; other methods get HTTP 429 and are not audited.
  // ═══════════════════════════════════════════════════════════════════════════

  describe('rate limit', () => {
    it('counts every POST: 61st tools/call is a rate_limited tool error (audited), other methods get 429 (not audited)', async () => {
      const key = await createApiKey(t.prisma, A.tenantId);
      // 30 tools/list + 30 tools/call = 60 requests, all allowed.
      for (let i = 1; i <= 60; i += 1) {
        const res =
          i % 2 === 1
            ? await rawMcp(
                baseUrl,
                'POST',
                { Authorization: `Bearer ${key.apiKey}` },
                { jsonrpc: '2.0', id: i, method: 'tools/list', params: {} },
              )
            : await rawToolCall(baseUrl, key.apiKey, i, 'check_budget', {});
        const result = rawResult(res);
        if (res.status !== 200 || !result || result['isError'] === true) {
          throw new Error(
            `request ${i} should pass: HTTP ${res.status} ${res.body.slice(0, 300)}`,
          );
        }
      }

      const overCall = await rawToolCall(
        baseUrl,
        key.apiKey,
        61,
        'get_usage',
        {},
      );
      expect({
        status: overCall.status,
        body: overCall.body.slice(0, 300),
      }).toMatchObject({ status: 200 });
      const overResult = rawResult(overCall);
      expect(overResult?.['structuredContent']).toBeUndefined();
      expect(rawErrorCode(overResult)).toBe('rate_limited');
      assertNoLeak(overCall.body);

      const overList = await rawMcp(
        baseUrl,
        'POST',
        { Authorization: `Bearer ${key.apiKey}` },
        { jsonrpc: '2.0', id: 62, method: 'tools/list', params: {} },
      );
      expect(overList.status).toBe(429);
      assertNoLeak(overList.body);

      expect(
        await scanKeys(t.redis, `tenant:${A.tenantId}:mcp:rl:${key.apiKeyId}`),
      ).toHaveLength(1);

      const otherKey = await rawToolCall(
        baseUrl,
        A.apiKey,
        1,
        'check_budget',
        {},
      );
      expect(otherKey.status).toBe(200);
      expect(rawResult(otherKey)?.['isError']).not.toBe(true);
      const otherTenant = await rawToolCall(
        baseUrl,
        B.apiKey,
        1,
        'check_budget',
        {},
      );
      expect(otherTenant.status).toBe(200);
      expect(rawResult(otherTenant)?.['isError']).not.toBe(true);

      // 30 ok tools/call + the rate-limited one; tools/list never audited.
      const rows = (await auditRows(t.prisma, A.tenantId)).filter(
        (r) => r.api_key_id === key.apiKeyId,
      );
      expect(rows).toHaveLength(31);
      expect(
        rows
          .slice(0, 30)
          .every((r) => r.tool === 'check_budget' && r.outcome === 'ok'),
      ).toBe(true);
      expect(rows[30]).toMatchObject({
        tool: 'get_usage',
        outcome: 'error',
        error_code: 'rate_limited',
      });
    }, 90_000);

    // Amended: audit ceiling at 2x the limit. Over the limit, tools/call
    // messages 61-120 in the window get the audited rate_limited error;
    // beyond that the whole POST gets 429 with no audit row.
    it('audits rate_limited only up to 2x the limit; beyond it every POST is 429 with no audit row', async () => {
      const key = await createApiKey(t.prisma, A.tenantId);
      const mine = async () =>
        (await auditRows(t.prisma, A.tenantId)).filter(
          (r) => r.api_key_id === key.apiKeyId,
        );
      for (let i = 1; i <= 120; i += 1) {
        const res = await rawToolCall(
          baseUrl,
          key.apiKey,
          i,
          'check_budget',
          {},
        );
        expect(res.status).toBe(200);
        const code = rawErrorCode(rawResult(res));
        if (i <= 60 ? code !== undefined : code !== 'rate_limited') {
          throw new Error(
            `request ${i}: unexpected outcome ${res.body.slice(0, 300)}`,
          );
        }
      }
      const before = await mine();
      expect(before).toHaveLength(120);
      expect(
        before.filter((r) => r.error_code === 'rate_limited'),
      ).toHaveLength(60);

      for (const id of [121, 122, 123]) {
        const over = await rawToolCall(
          baseUrl,
          key.apiKey,
          id,
          'get_usage',
          {},
        );
        expect(over.status).toBe(429);
        const body = JSON.parse(over.body) as Json;
        expect(body).toMatchObject({ jsonrpc: '2.0', id });
        expect(typeof (body['error'] as Json)['code']).toBe('number');
        assertNoLeak(over.body);
      }
      const list = await rawMcp(
        baseUrl,
        'POST',
        { Authorization: `Bearer ${key.apiKey}` },
        { jsonrpc: '2.0', id: 124, method: 'tools/list', params: {} },
      );
      expect(list.status).toBe(429);
      expect(await mine()).toHaveLength(120);

      // One warning per key per window is deduplicated under this key.
      const warnKey = `tenant:${A.tenantId}:mcp:rlwarn:${key.apiKeyId}`;
      expect(await t.redis.exists(warnKey)).toBe(1);
      const ttl = await t.redis.ttl(warnKey);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60);

      // Other keys are unaffected.
      const other = await rawToolCall(baseUrl, A.apiKey, 1, 'check_budget', {});
      expect(rawErrorCode(rawResult(other))).toBeUndefined();
    }, 120_000);

    // Amended: every JSON-RPC message counts (a batch of n costs n), and a
    // batch may hold at most 10 messages.
    it('a batch of 10 tools/call costs 10 slots; a batch of 11 is HTTP 400, costs 1 and is not audited', async () => {
      const key = await createApiKey(t.prisma, A.tenantId);
      const rlKey = `tenant:${A.tenantId}:mcp:rl:${key.apiKeyId}`;
      const calls = (n: number, from: number) =>
        Array.from({ length: n }, (_, i) => ({
          jsonrpc: '2.0',
          id: from + i,
          method: 'tools/call',
          params: { name: 'check_budget', arguments: {} },
        }));
      const headers = { Authorization: `Bearer ${key.apiKey}` };

      const ten = await rawMcp(baseUrl, 'POST', headers, calls(10, 1));
      expect(ten.status).toBe(200);
      expect(ten.messages).toHaveLength(10);
      expect(
        ten.messages.every(
          (m) => (m['result'] as Json | undefined)?.['isError'] !== true,
        ),
      ).toBe(true);
      expect(await t.redis.zcard(rlKey)).toBe(10);
      expect(
        (await auditRows(t.prisma, A.tenantId)).filter(
          (r) => r.api_key_id === key.apiKeyId,
        ),
      ).toHaveLength(10);

      const eleven = await rawMcp(baseUrl, 'POST', headers, calls(11, 100));
      expect(eleven.status).toBe(400);
      const body = JSON.parse(eleven.body) as Json;
      expect(body).toMatchObject({ jsonrpc: '2.0', id: null });
      expect(typeof (body['error'] as Json)['code']).toBe('number');
      assertNoLeak(eleven.body);
      expect(await t.redis.zcard(rlKey)).toBe(11);
      expect(
        (await auditRows(t.prisma, A.tenantId)).filter(
          (r) => r.api_key_id === key.apiKeyId,
        ),
      ).toHaveLength(10);

      // Four more batches of 10 fit (11 -> 51 slots used, 9 left) ...
      for (let i = 0; i < 4; i += 1) {
        expect(
          (await rawMcp(baseUrl, 'POST', headers, calls(10, 200 + i * 10)))
            .status,
        ).toBe(200);
      }
      expect(await t.redis.zcard(rlKey)).toBe(51);
      // ... and a batch needing more slots than remain is limited as a whole:
      // its tools/calls get audited rate_limited errors, none runs.
      const tooBig = await rawMcp(baseUrl, 'POST', headers, calls(10, 300));
      expect(tooBig.status).toBe(200);
      expect(tooBig.messages).toHaveLength(10);
      expect(
        tooBig.messages.map((m) => rawErrorCode(m['result'] as Json)),
      ).toEqual(Array(10).fill('rate_limited'));
      expect(await t.redis.zcard(rlKey)).toBe(51);
    }, 60_000);
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Error hygiene. "internal_error never leaks stack traces, SQL or internal
  // details." (Every tool error in this suite also goes through assertNoLeak
  // in call().)
  // ═══════════════════════════════════════════════════════════════════════════

  describe('error hygiene', () => {
    it('tool errors are isError with NO structuredContent and a JSON {error:{code,message}} text item', async () => {
      const client = await mcp(A.apiKey);
      const out = await call(client, 'get_usage', { from: 'not-a-date' });
      expectToolError(out, 'invalid_input');
      const raw = (out as { raw: Json }).raw;
      expect(raw['isError']).toBe(true);
      expect(raw['structuredContent']).toBeUndefined();
      const content = raw['content'] as Array<{ type: string; text: string }>;
      expect(content).toEqual([{ type: 'text', text: expect.any(String) }]);
      expect(JSON.parse(content[0].text)).toEqual({
        error: { code: 'invalid_input', message: expect.any(String) },
      });
    });

    it('a client that has called listTools() receives tool errors as results, not exceptions', async () => {
      // Real clients (Claude Code) list tools first; the SDK then validates
      // any structuredContent against the outputSchema.
      const client = await connectMcp(baseUrl, A.apiKey);
      openClients.push(client);
      await client.listTools();
      const calls: Array<[string, Json, string]> = [
        ['get_usage', { from: D0, to: D5 }, 'invalid_input'],
        [
          'simulate_route',
          { model: 'gpt-4o', tenantId: B.tenantId },
          'invalid_input',
        ],
        ['set_budget', { monthlyBudgetUsd: 50 }, 'forbidden'],
      ];
      for (const [name, args, code] of calls) {
        const raw = (await client.callTool({ name, arguments: args })) as Json;
        expect(raw['isError']).toBe(true);
        expect(raw['structuredContent']).toBeUndefined();
        const text = (raw['content'] as Array<{ text: string }>)[0].text;
        expect(
          (JSON.parse(text) as { error: { code: string } }).error.code,
        ).toBe(code);
      }
    });

    it('an unknown tool fails without leaking internals', async () => {
      const client = await mcp(A.apiKey);
      const out = await callTool(client, 'drop_all_tenants', {
        tenantId: B.tenantId,
      });
      expect(out.kind).not.toBe('ok');
      assertNoLeak(
        out.kind === 'protocol_error' ? out.message : JSON.stringify(out),
      );
      expect(await t.prisma.tenant.count()).toBe(2);
    });

    it('a malformed JSON-RPC body is a 4xx without internals', async () => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${A.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":',
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      assertNoLeak(await res.text());
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // "When MCP_CONFIRM_SECRET is unset, writes are disabled and both steps fail
  // with writes_disabled. The app must still boot without it."
  // A second app instance, loaded in an isolated module registry with the
  // variable removed (ConfigModule snapshots process.env at import time).
  // ═══════════════════════════════════════════════════════════════════════════

  describe('with MCP_CONFIRM_SECRET unset', () => {
    let off: TestApp;
    let offUrl: string;
    let configuredSecret: unknown;

    beforeAll(async () => {
      delete process.env.MCP_CONFIRM_SECRET;
      await jest.isolateModulesAsync(async () => {
        const appModule = await import('./helpers/app');
        const nestConfig = await import('@nestjs/config');
        off = await appModule.bootApp();
        configuredSecret = off.app
          .get(nestConfig.ConfigService)
          .get('MCP_CONFIRM_SECRET');
      });
      offUrl = await listen(off);
    });

    // The outer beforeEach's resetDb() calls loadTestEnv(), which re-applies
    // .env.test (including MCP_CONFIRM_SECRET) to process.env, and Nest's
    // ConfigService falls back to process.env at read time for keys the
    // validated config lacks. Remove it again after that hook, so the app
    // really runs without a secret for the whole test.
    beforeEach(() => {
      delete process.env.MCP_CONFIRM_SECRET;
    });

    afterAll(async () => {
      await off?.close();
      process.env.MCP_CONFIRM_SECRET = TEST_MCP_CONFIRM_SECRET;
    });

    it('boots, really has no secret, and still serves read tools', async () => {
      // A .env file providing the secret would make this suite meaningless.
      expect(configuredSecret).toBeUndefined();
      const client = await mcp(A.apiKey, offUrl);
      expect((await ok<BudgetOut>(client, 'check_budget')).status).toBe(
        'no_budget',
      );
    });

    it('both steps fail with writes_disabled; no token, no change', async () => {
      const key = await createApiKey(t.prisma, B.tenantId, {
        scopes: ['budget:write'],
      });
      const client = await mcp(key.apiKey, offUrl);
      const step1 = await call(client, 'set_budget', { monthlyBudgetUsd: 800 });
      expectToolError(step1, 'writes_disabled');
      expect(JSON.stringify(step1)).not.toMatch(TOKEN_LIKE_RE);

      const token = signToken(
        {
          v: 1,
          tenantId: B.tenantId,
          apiKeyId: key.apiKeyId,
          proposed: 800,
          previous: 777,
          nonce: randomUUID(),
          exp: Math.floor(Date.now() / 1000) + 300,
        },
        TEST_MCP_CONFIRM_SECRET,
      );
      expectToolError(
        await call(client, 'set_budget', {
          monthlyBudgetUsd: 800,
          confirmToken: token,
        }),
        'writes_disabled',
      );
      expect(await tenantBudget(t.prisma, B.tenantId)).toBe(777);
      const rows = await auditRows(t.prisma, B.tenantId);
      expect(rows.map((r) => r.error_code)).toEqual([
        'writes_disabled',
        'writes_disabled',
      ]);
    });
  });
});
