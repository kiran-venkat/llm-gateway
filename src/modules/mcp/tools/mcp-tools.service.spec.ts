import { RoutingRule } from '@prisma/client';
import { AnalyticsService } from '../../analytics/analytics.service';
import { BudgetCheckerService } from '../../usage/budget-checker.service';
import { RouterService } from '../../router/router.service';
import { McpToolError } from '../mcp-errors';
import {
  McpToolsService,
  explainRoute,
  percent,
  round2,
} from './mcp-tools.service';

const NOW = new Date('2026-12-26T10:00:00.000Z');
const T = 'tenant-1';

function rule(o: Partial<RoutingRule>): RoutingRule {
  return {
    id: 'r1',
    tenantId: T,
    name: 'n',
    priority: 1,
    conditions: {},
    targetProvider: 'openai',
    targetModel: 'gpt-4o',
    isActive: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...o,
  };
}

describe('McpToolsService', () => {
  let analytics: {
    getUsageTimeSeries: jest.Mock;
    getCostBreakdown: jest.Mock;
    getCacheCounters: jest.Mock;
  };
  let budget: { getBudgetSnapshot: jest.Mock };
  let router: { explain: jest.Mock; listRules: jest.Mock };
  let svc: McpToolsService;

  beforeEach(() => {
    analytics = {
      getUsageTimeSeries: jest.fn(),
      getCostBreakdown: jest.fn(),
      getCacheCounters: jest.fn(),
    };
    budget = { getBudgetSnapshot: jest.fn() };
    router = { explain: jest.fn(), listRules: jest.fn() };
    svc = new McpToolsService(
      analytics as unknown as AnalyticsService,
      budget as unknown as BudgetCheckerService,
      router as unknown as RouterService,
    );
  });

  describe('get_usage', () => {
    it('reuses the analytics usage query with the resolved range and maps fields', async () => {
      analytics.getUsageTimeSeries.mockResolvedValue({
        totals: {
          requests: 3,
          input_tokens: 10,
          output_tokens: 5,
          cost_usd: 0.25,
        },
        series: [
          {
            date: '2026-12-25',
            requests: 3,
            input_tokens: 10,
            output_tokens: 5,
            cost_usd: 0.25,
            tokens: 15,
          },
        ],
      });
      const out = await svc.getUsage(T, { provider: 'openai' }, NOW);
      expect(analytics.getUsageTimeSeries).toHaveBeenCalledWith(
        T,
        expect.objectContaining({
          start: '2026-11-27',
          end: '2026-12-26',
          granularity: 'day',
          provider: 'openai',
        }),
      );
      expect(analytics.getUsageTimeSeries.mock.calls[0][1]).not.toHaveProperty(
        'model',
      );
      expect(out).toEqual({
        from: '2026-11-27',
        to: '2026-12-26',
        totals: {
          requests: 3,
          inputTokens: 10,
          outputTokens: 5,
          costUsd: 0.25,
        },
        series: [
          {
            date: '2026-12-25',
            requests: 3,
            inputTokens: 10,
            outputTokens: 5,
            costUsd: 0.25,
          },
        ],
      });
    });

    it('invalid ranges are invalid_input before any query', async () => {
      await expect(
        svc.getUsage(T, { from: '2026-12-02', to: '2026-12-01' }, NOW),
      ).rejects.toMatchObject({ code: 'invalid_input' });
      expect(analytics.getUsageTimeSeries).not.toHaveBeenCalled();
    });
  });

  describe('get_cost_breakdown', () => {
    beforeEach(() => {
      analytics.getCostBreakdown.mockResolvedValue({
        total_cost_usd: 3,
        by_provider: [
          { provider: 'openai', cost_usd: 2, requests: 5 },
          { provider: 'anthropic', cost_usd: 1, requests: 2 },
        ],
        by_model: [
          { model: 'm1', provider: 'openai', cost_usd: 1, requests: 2 },
          { model: 'm2', provider: 'anthropic', cost_usd: 1, requests: 2 },
          { model: 'm1', provider: 'azure', cost_usd: 1, requests: 3 },
        ],
      });
      analytics.getCacheCounters.mockResolvedValue({
        hits: 1,
        misses: 2,
        savedUsd: 0.5,
      });
    });

    it('groups by provider by default with 2-decimal shares', async () => {
      const out = await svc.getCostBreakdown(T, { groupBy: 'provider' }, NOW);
      expect(out.groupBy).toBe('provider');
      expect(out.groups).toEqual([
        { key: 'openai', requests: 5, costUsd: 2, sharePct: 66.67 },
        { key: 'anthropic', requests: 2, costUsd: 1, sharePct: 33.33 },
      ]);
      expect(out.cache).toEqual({
        hits: 1,
        misses: 2,
        hitRatePct: 33.33,
        savedUsd: 0.5,
      });
      expect(out.totalCostUsd).toBe(3);
    });

    it('groups by model, merging the same model across providers, cost desc then key', async () => {
      const out = await svc.getCostBreakdown(T, { groupBy: 'model' }, NOW);
      expect(out.groups).toEqual([
        { key: 'm1', requests: 5, costUsd: 2, sharePct: 66.67 },
        { key: 'm2', requests: 2, costUsd: 1, sharePct: 33.33 },
      ]);
    });

    it('zero totals give zero percentages', async () => {
      analytics.getCostBreakdown.mockResolvedValue({
        total_cost_usd: 0,
        by_provider: [{ provider: 'x', cost_usd: 0, requests: 1 }],
        by_model: [],
      });
      analytics.getCacheCounters.mockResolvedValue({
        hits: 0,
        misses: 0,
        savedUsd: 0,
      });
      const out = await svc.getCostBreakdown(T, { groupBy: 'provider' }, NOW);
      expect(out.groups[0].sharePct).toBe(0);
      expect(out.cache.hitRatePct).toBe(0);
    });
  });

  describe('check_budget', () => {
    it('no budget', async () => {
      budget.getBudgetSnapshot.mockResolvedValue({
        monthlyBudgetUsd: null,
        monthToDateSpendUsd: 4,
        pct: null,
        status: 'no_budget',
      });
      await expect(svc.checkBudget(T, NOW)).resolves.toEqual({
        monthlyBudgetUsd: null,
        monthToDateSpendUsd: 4,
        remainingUsd: null,
        pctUsed: null,
        status: 'no_budget',
        periodEndsAt: '2027-01-01T00:00:00.000Z',
      });
    });

    it('remaining never goes below 0', async () => {
      budget.getBudgetSnapshot.mockResolvedValue({
        monthlyBudgetUsd: 10,
        monthToDateSpendUsd: 12,
        pct: 120,
        status: 'exceeded',
      });
      await expect(svc.checkBudget(T, NOW)).resolves.toMatchObject({
        remainingUsd: 0,
        pctUsed: 120,
        status: 'exceeded',
      });
      budget.getBudgetSnapshot.mockResolvedValue({
        monthlyBudgetUsd: 10,
        monthToDateSpendUsd: 2.5,
        pct: 25,
        status: 'ok',
      });
      await expect(svc.checkBudget(T, NOW)).resolves.toMatchObject({
        remainingUsd: 7.5,
      });
    });
  });

  describe('simulate_route', () => {
    it('passes provider/tag as the x-provider/x-tag inputs and reports the rule', async () => {
      const r = rule({ tenantId: null, name: 'g', priority: 3 });
      router.explain.mockResolvedValue({
        provider: 'openai',
        model: 'gpt-4o',
        step: 'rule',
        rule: r,
      });
      const out = await svc.simulateRoute(T, { model: 'x', tag: 'cheap' });
      expect(router.explain).toHaveBeenCalledWith(
        { model: 'x', xTag: 'cheap' },
        T,
      );
      expect(out).toMatchObject({
        step: 'rule',
        rule: { id: 'r1', name: 'g', priority: 3, scope: 'global' },
      });
      expect(out.explanation).toMatch(/'g' \(global, priority 3\)/);
    });

    it('no_route when nothing resolves', async () => {
      router.explain.mockResolvedValue(null);
      await expect(svc.simulateRoute(T, { model: 'x' })).rejects.toBeInstanceOf(
        McpToolError,
      );
      await expect(svc.simulateRoute(T, { model: 'x' })).rejects.toMatchObject({
        code: 'no_route',
      });
    });
  });

  describe('list_routing_rules', () => {
    it('maps rules, scopes and normalises catch-all conditions', async () => {
      router.listRules.mockResolvedValue([
        rule({ id: 'a', conditions: { tag: 't' } }),
        rule({ id: 'b', tenantId: null, conditions: null }),
        rule({ id: 'c', conditions: [1, 2] }),
      ]);
      const out = await svc.listRoutingRules(T, { includeInactive: true });
      expect(router.listRules).toHaveBeenCalledWith(T, true);
      expect(out.rules.map((r) => [r.id, r.scope, r.conditions])).toEqual([
        ['a', 'tenant', { tag: 't' }],
        ['b', 'global', {}],
        ['c', 'tenant', {}],
      ]);
    });
  });
});

describe('helpers', () => {
  it('round2 / percent', () => {
    expect(round2(1.005)).toBe(1.01);
    expect(percent(1, 3)).toBe(33.33);
    expect(percent(1, 0)).toBe(0);
  });

  it('explainRoute covers every step', () => {
    for (const step of [
      'header',
      'exact_model',
      'model_prefix',
      'fallback',
    ] as const) {
      expect(
        explainRoute({ provider: 'p', model: 'm', step, rule: null }),
      ).toMatch(/p/);
    }
  });
});
