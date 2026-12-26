import { Injectable } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CallToolRequestSchema,
  CallToolResult,
  ToolAnnotations,
} from '@modelcontextprotocol/sdk/types.js';
import { MCP_SERVER_NAME } from './mcp.constants';
import {
  McpCallContext,
  McpToolRunner,
  ToolHandler,
  ToolSpec,
} from './mcp-tool-runner.service';
import { McpToolsService } from './tools/mcp-tools.service';
import { SetBudgetService } from './tools/set-budget.service';
import * as S from './tools/tool-schemas';

/** package.json version (dist/modules/mcp and src/modules/mcp are both 3 levels deep). */
export function readPackageVersion(): string {
  try {
    const raw = readFileSync(join(__dirname, '../../../package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const PACKAGE_VERSION = readPackageVersion();

export const MCP_INSTRUCTIONS = [
  'LLM Gateway MCP server. Every tool works on the tenant that owns the API key you connected with; there is no way to name another tenant.',
  'Read tools: get_usage (requests, tokens and cost per UTC day), get_cost_breakdown (cost by provider or model, plus response-cache stats), check_budget (monthly budget, month-to-date spend and status), simulate_route (which provider and model a request would be routed to, and why; no request is sent), list_routing_rules (rules in evaluation order).',
  'Dates are YYYY-MM-DD UTC days, inclusive; the default range is the last 30 days and the maximum is 92 days. Money is USD.',
  'Changing the budget is a two-step flow with set_budget: (1) call it with monthlyBudgetUsd (a number, or null to remove the budget) and no confirmToken; this is a dry run that changes nothing and returns the projected status and a confirmToken valid for 5 minutes. (2) Show the user the change and, once they agree, call set_budget again with the same monthlyBudgetUsd and that confirmToken. A token works once. If the budget changed in between you get budget_changed: run the dry run again.',
  'set_budget needs an API key with the budget:write scope (forbidden otherwise) and is disabled when the server has no MCP_CONFIRM_SECRET (writes_disabled).',
  'Errors come back as tool results with isError: true and one text item holding {"error":{"code","message"}}; codes: invalid_input, forbidden, writes_disabled, confirm_invalid, confirm_expired, confirm_replayed, budget_changed, no_route, rate_limited, internal_error. The limit is 60 JSON-RPC messages a minute per API key (a batch of n counts n; at most 10 messages per batch).',
].join('\n');

interface ToolEntry {
  name: string;
  title: string;
  description: string;
  annotations: ToolAnnotations;
  input: z.ZodObject;
  output: z.ZodObject;
  run(rawArgs: unknown, ctx: McpCallContext): Promise<CallToolResult>;
}

const usd = (n: number | null | undefined): string =>
  n === null || n === undefined ? 'none' : `$${n.toFixed(4)}`;

/**
 * Builds a fresh McpServer for one HTTP request (stateless mode: no session,
 * nothing shared between requests). The caller's identity is captured in the
 * closures; no tool argument can change it.
 */
@Injectable()
export class McpServerFactory {
  constructor(
    private readonly runner: McpToolRunner,
    private readonly tools: McpToolsService,
    private readonly setBudget: SetBudgetService,
  ) {}

  private entry<I, O>(
    meta: Omit<ToolEntry, 'run' | 'input' | 'output'>,
    input: z.ZodObject & z.ZodType<I>,
    output: z.ZodObject & z.ZodType<O>,
    summarize: (o: O) => string,
    handler: ToolHandler<I, O>,
  ): ToolEntry {
    const spec: ToolSpec<I, O> = { name: meta.name, input, output, summarize };
    return {
      ...meta,
      input,
      output,
      run: (rawArgs, ctx) => this.runner.run(spec, rawArgs, ctx, handler),
    };
  }

  /** The six tools, in tools/list order. */
  toolEntries(): ToolEntry[] {
    return [
      this.entry(
        {
          name: 'get_usage',
          title: 'Usage over time',
          description:
            'Requests, input/output tokens and cost (USD) per UTC day for this tenant, with totals. Optional provider/model filters. Default range: last 30 days; max 92 days.',
          annotations: S.READ_ONLY_ANNOTATIONS,
        },
        S.getUsageInput,
        S.getUsageOutput,
        (o) =>
          `Usage ${o.from} to ${o.to}: ${o.totals.requests} requests, ${o.totals.inputTokens} input / ${o.totals.outputTokens} output tokens, ${usd(o.totals.costUsd)} over ${o.series.length} day(s) with data.`,
        (input, ctx) => this.tools.getUsage(ctx.tenantId, input),
      ),
      this.entry(
        {
          name: 'get_cost_breakdown',
          title: 'Cost breakdown',
          description:
            'Cost (USD) for a date range grouped by provider or model, each with its share of the total. Also all-time response-cache counters (hits, misses, hit rate, estimated savings since the tenant started; not limited to the range). Default range: last 30 days; max 92 days.',
          annotations: S.READ_ONLY_ANNOTATIONS,
        },
        S.getCostBreakdownInput,
        S.getCostBreakdownOutput,
        (o) => {
          const top = o.groups
            .slice(0, 3)
            .map((g) => `${g.key} ${usd(g.costUsd)} (${g.sharePct}%)`)
            .join(', ');
          return `Cost ${o.from} to ${o.to}: ${usd(o.totalCostUsd)} by ${o.groupBy}${top ? `; top: ${top}` : ''}. Cache hit rate ${o.cache.hitRatePct}%.`;
        },
        (input, ctx) => this.tools.getCostBreakdown(ctx.tenantId, input),
      ),
      this.entry(
        {
          name: 'check_budget',
          title: 'Check monthly budget',
          description:
            "The tenant's monthly budget, month-to-date spend, remaining amount, percent used and status (ok, warning at 80%, exceeded at 100%, or no_budget), and when the period resets.",
          annotations: S.READ_ONLY_ANNOTATIONS,
        },
        S.checkBudgetInput,
        S.checkBudgetOutput,
        (o) =>
          o.monthlyBudgetUsd === null
            ? `No monthly budget set. Month-to-date spend ${usd(o.monthToDateSpendUsd)}.`
            : `Budget ${usd(o.monthlyBudgetUsd)}, spent ${usd(o.monthToDateSpendUsd)} (${(o.pctUsed ?? 0).toFixed(2)}%), status ${o.status}. Period ends ${o.periodEndsAt}.`,
        (_input, ctx) => this.tools.checkBudget(ctx.tenantId),
      ),
      this.entry(
        {
          name: 'simulate_route',
          title: 'Simulate routing',
          description:
            "Which provider and model a request for this model would be sent to, which step decided it (header, rule, exact_model, model_prefix or fallback) and why. Uses the gateway's own routing code; sends nothing to any provider and changes nothing. Rules with max_tokens conditions never match here (no max_tokens is simulated).",
          annotations: S.READ_ONLY_ANNOTATIONS,
        },
        S.simulateRouteInput,
        S.simulateRouteOutput,
        (o) =>
          `Routes to ${o.provider} / ${o.model} (step: ${o.step}). ${o.explanation}`,
        (input, ctx) => this.tools.simulateRoute(ctx.tenantId, input),
      ),
      this.entry(
        {
          name: 'list_routing_rules',
          title: 'List routing rules',
          description:
            "The tenant's routing rules and the global rules, in the order the router evaluates them (priority ascending). Active rules only unless includeInactive is true.",
          annotations: S.READ_ONLY_ANNOTATIONS,
        },
        S.listRoutingRulesInput,
        S.listRoutingRulesOutput,
        (o) => `${o.rules.length} routing rule(s).`,
        (input, ctx) => this.tools.listRoutingRules(ctx.tenantId, input),
      ),
      this.entry(
        {
          name: 'set_budget',
          title: 'Set monthly budget (two-step)',
          description:
            'Change the monthly budget in two steps. 1) Call without confirmToken: a dry run that changes nothing and returns the projected status and a confirmToken (valid 5 minutes, single use). 2) After the user agrees, call again with the same monthlyBudgetUsd and the confirmToken to apply. null removes the budget. Requires the budget:write key scope.',
          annotations: S.SET_BUDGET_ANNOTATIONS,
        },
        S.setBudgetInput,
        S.setBudgetOutput,
        (o) =>
          o.applied
            ? `Budget changed from ${usd(o.previousMonthlyBudgetUsd)} to ${usd(o.currentMonthlyBudgetUsd)} (audit ${o.auditId}).`
            : `Dry run: budget ${usd(o.currentMonthlyBudgetUsd)} → ${usd(o.proposedMonthlyBudgetUsd)}; projected status ${o.projectedStatus}. Nothing changed. To apply, call set_budget again with the same monthlyBudgetUsd and confirmToken before ${o.expiresAt}.`,
        (input, ctx, ticket) => this.setBudget.run(input, ctx, ticket),
      ),
    ];
  }

  create(ctx: McpCallContext): McpServer {
    const server = new McpServer(
      { name: MCP_SERVER_NAME, title: 'LLM Gateway', version: PACKAGE_VERSION },
      { instructions: MCP_INSTRUCTIONS },
    );
    const entries = this.toolEntries();
    const byName = new Map(entries.map((e) => [e.name, e]));

    // registerTool publishes each tool (name, title, description, strict
    // input JSON Schema, output schema, annotations) through tools/list.
    for (const e of entries) {
      server.registerTool(
        e.name,
        {
          title: e.title,
          description: e.description,
          inputSchema: e.input,
          outputSchema: e.output,
          annotations: e.annotations,
        },
        (args: Record<string, unknown>) => e.run(args, ctx),
      );
    }

    // tools/call is dispatched here instead of through McpServer's built-in
    // handler, which validates arguments BEFORE the callback and answers bad
    // input with an unaudited plain-text error. The contract needs the raw
    // arguments in our wrapper (validated there with the same strict zod
    // schema, so bad input is an audited invalid_input), and an audit row for
    // unknown tool names too. Server.setRequestHandler is the SDK's public
    // low-level API and keeps its CallToolResult validation.
    server.server.setRequestHandler(CallToolRequestSchema, (request) => {
      const entry = byName.get(request.params.name);
      return entry
        ? entry.run(request.params.arguments, ctx)
        : this.runner.runUnknown(
            request.params.name,
            request.params.arguments,
            ctx,
          );
    });

    return server;
  }
}
