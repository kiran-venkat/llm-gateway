import { Injectable } from '@nestjs/common';
import { RoutingRule } from '@prisma/client';
import { AnalyticsService } from '../../analytics/analytics.service';
import { UsageQueryDto } from '../../analytics/dto/usage-query.dto';
import { CostQueryDto } from '../../analytics/dto/cost-query.dto';
import {
  BudgetCheckerService,
  startOfNextMonthUtc,
} from '../../usage/budget-checker.service';
import { RouteDecision, RouterService } from '../../router/router.service';
import { McpToolError } from '../mcp-errors';
import { resolveDateRange } from '../utils/date-range.util';
import {
  CheckBudgetOutput,
  GetCostBreakdownInput,
  GetCostBreakdownOutput,
  GetUsageInput,
  GetUsageOutput,
  ListRoutingRulesInput,
  ListRoutingRulesOutput,
  SimulateRouteInput,
  SimulateRouteOutput,
} from './tool-schemas';

/** Round to 2 decimals (percentages). */
export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** part / whole as a 0-100 percentage with 2 decimals; 0 when whole is 0. */
export function percent(part: number, whole: number): number {
  return whole > 0 ? round2((part / whole) * 100) : 0;
}

function ruleScope(rule: Pick<RoutingRule, 'tenantId'>): 'tenant' | 'global' {
  return rule.tenantId === null ? 'global' : 'tenant';
}

/**
 * The router treats null, non-object (and array) conditions as "match
 * everything", so they are reported as {} (the same meaning).
 */
function normalizeConditions(conditions: unknown): Record<string, unknown> {
  return conditions !== null &&
    typeof conditions === 'object' &&
    !Array.isArray(conditions)
    ? (conditions as Record<string, unknown>)
    : {};
}

export function explainRoute(decision: RouteDecision): string {
  const { provider, model, step, rule } = decision;
  switch (step) {
    case 'header':
      return `The x-provider header forces provider '${provider}'; model '${model}' is sent unchanged. Routing rules are not consulted.`;
    case 'rule': {
      const r = rule as RoutingRule;
      return `Routing rule '${r.name}' (${ruleScope(r)}, priority ${r.priority}) matched first and routes to ${provider} / ${model}.`;
    }
    case 'exact_model':
      return `No routing rule matched; '${model}' is a known ${provider} model.`;
    case 'model_prefix':
      return `No routing rule matched; '${model}' matches a known ${provider} model-name prefix.`;
    case 'fallback':
      return `No routing rule, known model or prefix matched; the request falls back to the tenant's first active provider config (${provider}).`;
  }
}

/**
 * The five read-only tools. Every call is scoped by the caller's tenantId
 * (from AuthContext) and reuses the existing services, so MCP answers are
 * the same numbers the REST API and the gateway itself use.
 */
@Injectable()
export class McpToolsService {
  constructor(
    private readonly analytics: AnalyticsService,
    private readonly budgetChecker: BudgetCheckerService,
    private readonly router: RouterService,
  ) {}

  async getUsage(
    tenantId: string,
    input: GetUsageInput,
    now: Date = new Date(),
  ): Promise<GetUsageOutput> {
    const { from, to } = resolveDateRange(input.from, input.to, now);
    const query = Object.assign(new UsageQueryDto(), {
      start: from,
      end: to,
      granularity: 'day' as const,
      ...(input.provider !== undefined && { provider: input.provider }),
      ...(input.model !== undefined && { model: input.model }),
    });
    const usage = await this.analytics.getUsageTimeSeries(tenantId, query);
    return {
      from,
      to,
      totals: {
        requests: usage.totals.requests,
        inputTokens: usage.totals.input_tokens,
        outputTokens: usage.totals.output_tokens,
        costUsd: usage.totals.cost_usd,
      },
      series: usage.series.map((row) => ({
        date: row.date,
        requests: row.requests,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        costUsd: row.cost_usd,
      })),
    };
  }

  async getCostBreakdown(
    tenantId: string,
    input: GetCostBreakdownInput,
    now: Date = new Date(),
  ): Promise<GetCostBreakdownOutput> {
    const { from, to } = resolveDateRange(input.from, input.to, now);
    const groupBy = input.groupBy ?? 'provider';
    const query = Object.assign(new CostQueryDto(), { start: from, end: to });
    const [cost, cache] = await Promise.all([
      this.analytics.getCostBreakdown(tenantId, query),
      this.analytics.getCacheCounters(tenantId),
    ]);

    const totals = new Map<string, { requests: number; costUsd: number }>();
    const rows =
      groupBy === 'provider'
        ? cost.by_provider.map((r) => ({ key: r.provider, ...r }))
        : cost.by_model.map((r) => ({ key: r.model, ...r }));
    for (const row of rows) {
      // by_model rows are per (model, provider): one group per model name.
      const acc = totals.get(row.key) ?? { requests: 0, costUsd: 0 };
      acc.requests += row.requests;
      acc.costUsd += row.cost_usd;
      totals.set(row.key, acc);
    }
    const total = cost.total_cost_usd;
    const groups = [...totals.entries()]
      .map(([key, g]) => ({
        key,
        requests: g.requests,
        costUsd: g.costUsd,
        sharePct: percent(g.costUsd, total),
      }))
      .sort((a, b) => b.costUsd - a.costUsd || a.key.localeCompare(b.key));

    return {
      from,
      to,
      groupBy,
      totalCostUsd: total,
      groups,
      cache: {
        hits: cache.hits,
        misses: cache.misses,
        hitRatePct: percent(cache.hits, cache.hits + cache.misses),
        savedUsd: cache.savedUsd,
      },
    };
  }

  async checkBudget(
    tenantId: string,
    now: Date = new Date(),
  ): Promise<CheckBudgetOutput> {
    const snap = await this.budgetChecker.getBudgetSnapshot(tenantId);
    return {
      monthlyBudgetUsd: snap.monthlyBudgetUsd,
      monthToDateSpendUsd: snap.monthToDateSpendUsd,
      remainingUsd:
        snap.monthlyBudgetUsd === null
          ? null
          : Math.max(0, snap.monthlyBudgetUsd - snap.monthToDateSpendUsd),
      pctUsed: snap.pct,
      status: snap.status,
      periodEndsAt: startOfNextMonthUtc(now).toISOString(),
    };
  }

  async simulateRoute(
    tenantId: string,
    input: SimulateRouteInput,
  ): Promise<SimulateRouteOutput> {
    const decision = await this.router.explain(
      {
        model: input.model,
        ...(input.provider !== undefined && { xProvider: input.provider }),
        ...(input.tag !== undefined && { xTag: input.tag }),
      },
      tenantId,
    );
    if (!decision) {
      throw new McpToolError(
        'no_route',
        `No provider could be resolved for model '${input.model}': no rule, known model, prefix or active provider config matches.`,
      );
    }
    return {
      provider: decision.provider,
      model: decision.model,
      step: decision.step,
      rule: decision.rule
        ? {
            id: decision.rule.id,
            name: decision.rule.name,
            priority: decision.rule.priority,
            scope: ruleScope(decision.rule),
          }
        : null,
      explanation: explainRoute(decision),
    };
  }

  async listRoutingRules(
    tenantId: string,
    input: ListRoutingRulesInput,
  ): Promise<ListRoutingRulesOutput> {
    const rules = await this.router.listRules(
      tenantId,
      input.includeInactive ?? false,
    );
    return {
      rules: rules.map((rule) => ({
        id: rule.id,
        name: rule.name,
        priority: rule.priority,
        conditions: normalizeConditions(rule.conditions),
        targetProvider: rule.targetProvider,
        targetModel: rule.targetModel,
        isActive: rule.isActive,
        scope: ruleScope(rule),
      })),
    };
  }
}
