import { z } from 'zod';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { isCalendarDate } from '../utils/date-range.util';

/**
 * Input and output schemas of the six MCP tools (docs/plans/mcp.md, "Tools").
 *
 * Input schemas are strict (`z.strictObject`): an unknown key, including any
 * identity argument such as tenantId, is `invalid_input`. They are published
 * as JSON Schema by tools/list and are also what the tool runner validates
 * against, so the published and the enforced schema cannot drift.
 */

// ─── Shared pieces ─────────────────────────────────────────────────────────

const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
  .refine(isCalendarDate, 'must be a real calendar date')
  .describe('UTC day, YYYY-MM-DD (inclusive)');

const rangeShape = {
  from: dateString
    .optional()
    .describe(
      'First UTC day, YYYY-MM-DD, inclusive. Default: 29 days before `to`.',
    ),
  to: dateString
    .optional()
    .describe('Last UTC day, YYYY-MM-DD, inclusive. Default: today (UTC).'),
};

/** USD amount with at most 4 decimals, matching tenants.monthlyBudgetUsd Decimal(10,4). */
export const MAX_MONTHLY_BUDGET_USD = 999999.9999;

export function hasAtMostFourDecimals(value: number): boolean {
  return Math.round(value * 10_000) / 10_000 === value;
}

const budgetStatus = z.enum(['ok', 'warning', 'exceeded', 'no_budget']);

export const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  openWorldHint: false,
};

export const SET_BUDGET_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

// ─── 1. get_usage ──────────────────────────────────────────────────────────

export const getUsageInput = z.strictObject({
  ...rangeShape,
  provider: z
    .string()
    .max(50)
    .optional()
    .describe('Only this provider, e.g. "openai".'),
  model: z
    .string()
    .max(100)
    .optional()
    .describe('Only this model, e.g. "gpt-4o".'),
});

const usagePoint = {
  requests: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  costUsd: z.number(),
};

export const getUsageOutput = z.object({
  from: z.string(),
  to: z.string(),
  totals: z.object(usagePoint),
  series: z
    .array(z.object({ date: z.string(), ...usagePoint }))
    .describe('One entry per UTC day with data, ascending.'),
});

// ─── 2. get_cost_breakdown ─────────────────────────────────────────────────

export const getCostBreakdownInput = z.strictObject({
  ...rangeShape,
  groupBy: z
    .enum(['provider', 'model'])
    .default('provider')
    .describe('Group costs by provider (default) or by model.'),
});

export const getCostBreakdownOutput = z.object({
  from: z.string(),
  to: z.string(),
  groupBy: z.enum(['provider', 'model']),
  totalCostUsd: z.number(),
  groups: z
    .array(
      z.object({
        key: z.string(),
        requests: z.number().int(),
        costUsd: z.number(),
        sharePct: z.number().describe('0-100, 2 decimals.'),
      }),
    )
    .describe('Sorted by costUsd, highest first.'),
  cache: z
    .object({
      hits: z.number().int(),
      misses: z.number().int(),
      hitRatePct: z.number().describe('0-100, 2 decimals.'),
      savedUsd: z.number(),
    })
    .describe(
      'Response-cache counters since the tenant started (not limited to the range).',
    ),
});

// ─── 3. check_budget ───────────────────────────────────────────────────────

export const checkBudgetInput = z.strictObject({});

export const checkBudgetOutput = z.object({
  monthlyBudgetUsd: z.number().nullable(),
  monthToDateSpendUsd: z.number(),
  remainingUsd: z
    .number()
    .nullable()
    .describe('Budget minus spend, never below 0; null without a budget.'),
  pctUsed: z.number().nullable(),
  status: budgetStatus,
  periodEndsAt: z
    .string()
    .describe(
      'ISO datetime: the start of next month (UTC), when the period resets.',
    ),
});

// ─── 4. simulate_route ─────────────────────────────────────────────────────

export const simulateRouteInput = z.strictObject({
  model: z.string().min(1).max(100).describe('Requested model name.'),
  provider: z
    .string()
    .max(50)
    .optional()
    .describe('Simulates the x-provider header (forces this provider).'),
  tag: z
    .string()
    .max(100)
    .optional()
    .describe('Simulates the x-tag header (matched by rule conditions).'),
});

export const simulateRouteOutput = z.object({
  provider: z.string(),
  model: z.string(),
  step: z.enum(['header', 'rule', 'exact_model', 'model_prefix', 'fallback']),
  rule: z
    .object({
      id: z.string(),
      name: z.string(),
      priority: z.number().int(),
      scope: z.enum(['tenant', 'global']),
    })
    .nullable(),
  explanation: z.string(),
});

// ─── 5. list_routing_rules ─────────────────────────────────────────────────

export const listRoutingRulesInput = z.strictObject({
  includeInactive: z
    .boolean()
    .default(false)
    .describe('Also list inactive rules (default false).'),
});

export const listRoutingRulesOutput = z.object({
  rules: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        priority: z.number().int(),
        conditions: z.record(z.string(), z.unknown()),
        targetProvider: z.string(),
        targetModel: z.string(),
        isActive: z.boolean(),
        scope: z.enum(['tenant', 'global']),
      }),
    )
    .describe('In the order the router evaluates them (priority ascending).'),
});

// ─── 6. set_budget ─────────────────────────────────────────────────────────

export const setBudgetInput = z.strictObject({
  monthlyBudgetUsd: z
    .number()
    .gt(0)
    .lte(MAX_MONTHLY_BUDGET_USD)
    .refine(hasAtMostFourDecimals, 'must have at most 4 decimal places')
    .nullable()
    .describe(
      'New monthly budget in USD (0 < x <= 999999.9999, at most 4 decimals), or null to remove the budget.',
    ),
  confirmToken: z
    .string()
    .max(2048)
    .optional()
    .describe(
      'Omit for the dry run. To apply, repeat the same monthlyBudgetUsd with the confirmToken the dry run returned.',
    ),
});

/**
 * One object for both steps (an MCP outputSchema must be a JSON object
 * schema, so a union is not allowed at the root). `applied` tells them apart:
 * false → the dry-run fields are present; true → the applied fields are.
 */
export const setBudgetOutput = z.object({
  applied: z.boolean(),
  currentMonthlyBudgetUsd: z.number().nullable(),
  // Dry run (applied: false)
  proposedMonthlyBudgetUsd: z.number().nullable().optional(),
  monthToDateSpendUsd: z.number().optional(),
  projectedStatus: budgetStatus.optional(),
  confirmToken: z.string().optional(),
  expiresAt: z.string().optional(),
  // Applied (applied: true)
  previousMonthlyBudgetUsd: z.number().nullable().optional(),
  auditId: z.string().optional(),
});

export type GetUsageInput = z.infer<typeof getUsageInput>;
export type GetUsageOutput = z.infer<typeof getUsageOutput>;
export type GetCostBreakdownInput = z.infer<typeof getCostBreakdownInput>;
export type GetCostBreakdownOutput = z.infer<typeof getCostBreakdownOutput>;
export type CheckBudgetOutput = z.infer<typeof checkBudgetOutput>;
export type SimulateRouteInput = z.infer<typeof simulateRouteInput>;
export type SimulateRouteOutput = z.infer<typeof simulateRouteOutput>;
export type ListRoutingRulesInput = z.infer<typeof listRoutingRulesInput>;
export type ListRoutingRulesOutput = z.infer<typeof listRoutingRulesOutput>;
export type SetBudgetInput = z.infer<typeof setBudgetInput>;
export type SetBudgetOutput = z.infer<typeof setBudgetOutput>;
export type BudgetStatusValue = z.infer<typeof budgetStatus>;
