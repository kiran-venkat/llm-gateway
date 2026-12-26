import { Injectable } from '@nestjs/common';
import { AppLoggerService } from '../../common/logger/app-logger.service';
import { PrismaService } from '../../prisma/prisma.service';

/** Budget level thresholds (percent of the monthly budget). */
export const BUDGET_WARNING_PCT = 80;
export const BUDGET_EXCEEDED_PCT = 100;

export type BudgetLevel = 'ok' | 'warning' | 'exceeded';

/**
 * The tiered status for a spend against a (non-null) budget: exceeded at
 * >= 100%, warning at >= 80%, else ok. The single source of the thresholds,
 * used by checkBudget() (enforcement) and getBudgetSnapshot() (MCP).
 */
export function classifyBudget(
  monthlySpend: number,
  monthlyBudget: number,
): { status: BudgetLevel; pct: number } {
  const pct = (monthlySpend / monthlyBudget) * 100;
  if (pct >= BUDGET_EXCEEDED_PCT) return { status: 'exceeded', pct };
  if (pct >= BUDGET_WARNING_PCT) return { status: 'warning', pct };
  return { status: 'ok', pct };
}

/** Budget state for display (MCP check_budget / set_budget). */
export interface BudgetSnapshot {
  monthlyBudgetUsd: number | null;
  monthToDateSpendUsd: number;
  /** null without a budget. */
  pct: number | null;
  status: BudgetLevel | 'no_budget';
}

/** Midnight UTC on the first day of the month after `now`. */
export function startOfNextMonthUtc(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

export interface BudgetStatus {
  status: 'ok' | 'warning' | 'exceeded';
  pct: number | null;
  monthlySpend?: number;
  monthlyBudget?: number;
}

/**
 * Returns seconds from now until midnight on the first day of next month.
 * Used as the Redis TTL for the budget:exceeded key — the block automatically
 * lifts when the new billing period begins.
 *
 * Exported so it can be independently unit-tested.
 */
export function secondsUntilEndOfMonth(): number {
  const now = new Date();
  const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  return Math.ceil((endOfMonth.getTime() - now.getTime()) / 1000);
}

@Injectable()
export class BudgetCheckerService {
  private readonly logger = new AppLoggerService(BudgetCheckerService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Check a tenant's spend against their monthly budget.
   *
   * @param tenantId  The tenant to check.
   * @param _costJustAdded  The cost added in this request (reserved for future
   *   optimistic add-before-flush logic; currently the DB sum already includes
   *   the just-upserted cost because this is called after upsertDailyUsage).
   */
  async checkBudget(
    tenantId: string,
    _costJustAdded: number,
  ): Promise<BudgetStatus> {
    // Step 1: Load tenant — no budget configured means no limit
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { monthlyBudgetUsd: true },
    });
    if (!tenant?.monthlyBudgetUsd) {
      return { status: 'ok', pct: null };
    }

    const monthlyBudget = Number(tenant.monthlyBudgetUsd);

    // Step 2: Sum this month's spend from the daily aggregates table.
    const monthlySpend = await this.getMonthToDateSpend(tenantId);

    // Step 3-4: Percentage of budget consumed, tiered status
    const { status, pct } = classifyBudget(monthlySpend, monthlyBudget);
    if (status === 'exceeded') {
      this.logger.error('Budget exceeded', { tenantId, pct, monthlySpend });
    } else if (status === 'warning') {
      this.logger.warn('Budget warning', { tenantId, pct, monthlySpend });
    }
    return { status, pct, monthlySpend, monthlyBudget };
  }

  /**
   * This month's spend from usage_daily (the same query enforcement uses).
   * COALESCE ensures we get 0 (not NULL) when no rows exist this month.
   */
  async getMonthToDateSpend(tenantId: string): Promise<number> {
    const rows = await this.prisma.$queryRaw<Array<{ total: unknown }>>`
      SELECT COALESCE(SUM("totalCostUsd"), 0) AS total
      FROM usage_daily
      WHERE "tenantId" = ${tenantId}::uuid
      AND date >= date_trunc('month', CURRENT_DATE)
    `;
    return rows.length > 0 ? Number(rows[0].total) : 0;
  }

  /**
   * Budget, month-to-date spend and status for display, with the same
   * thresholds as checkBudget(). Unlike checkBudget(), spend is always
   * returned and a missing budget is 'no_budget'. Logs nothing.
   */
  async getBudgetSnapshot(tenantId: string): Promise<BudgetSnapshot> {
    const [tenant, monthToDateSpendUsd] = await Promise.all([
      this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { monthlyBudgetUsd: true },
      }),
      this.getMonthToDateSpend(tenantId),
    ]);
    const budget = tenant?.monthlyBudgetUsd;
    if (budget === null || budget === undefined) {
      return {
        monthlyBudgetUsd: null,
        monthToDateSpendUsd,
        pct: null,
        status: 'no_budget',
      };
    }
    const monthlyBudgetUsd = Number(budget);
    const { status, pct } = classifyBudget(
      monthToDateSpendUsd,
      monthlyBudgetUsd,
    );
    return { monthlyBudgetUsd, monthToDateSpendUsd, pct, status };
  }
}
