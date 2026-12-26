import { RoutingRule } from '@prisma/client';
import { minimatch } from 'minimatch';
import { MODEL_PREFIX_MAP, MODEL_PROVIDER_MAP } from './model-map.constant';

/**
 * The router's decision, as a pure function (no I/O). RouterService.resolve()
 * (the gateway hot path) and RouterService.explain() (MCP simulate_route)
 * both run it, so a simulation is the real decision, not a copy.
 *
 * Resolution order (first match wins):
 *   1. header        explicit x-provider header override
 *   2. rule          tenant + global routing rules, in the order given
 *                    (priority ASC from RouterRepository)
 *   3. exact_model   MODEL_PROVIDER_MAP
 *   4. model_prefix  MODEL_PREFIX_MAP (order-dependent, first match wins)
 *   5. fallback      the tenant's first active provider config
 *
 * The facts the decision may need (rules, active providers) come from the
 * database, and loading them must stay lazy so the hot path makes exactly the
 * queries it did before: none for an x-provider request, no provider-config
 * query when a rule or the model maps decide. So instead of taking them up
 * front, decideRoute() returns `need` when it reaches a step whose fact is
 * missing; the caller loads it and calls again.
 */

/** Shape of the JSONB conditions column on routing_rules */
interface RuleConditions {
  model_pattern?: string;
  tag?: string;
  max_tokens_gt?: number;
  max_tokens_lt?: number;
}

/** The request fields the decision reads. */
export interface RouteInputs {
  model: string;
  /** x-provider header */
  xProvider?: string;
  /** x-tag header */
  xTag?: string;
  maxTokens?: number;
}

export interface RouteFacts {
  /** Active tenant + global rules in evaluation order. */
  rules?: readonly RoutingRule[];
  /** Provider names of the tenant's active provider configs, in DB order. */
  activeProviders?: readonly string[];
}

export type RouteStep =
  | 'header'
  | 'rule'
  | 'exact_model'
  | 'model_prefix'
  | 'fallback';

export interface RouteDecision {
  provider: string;
  model: string;
  step: RouteStep;
  /** The matched rule when step is 'rule', else null. */
  rule: RoutingRule | null;
}

export type RouteOutcome =
  | { kind: 'decided'; decision: RouteDecision }
  | { kind: 'need'; fact: 'rules' | 'activeProviders' }
  | { kind: 'none' };

/**
 * Evaluate a rule's JSONB conditions against the request.
 * All present conditions must match (AND logic).
 * An empty/null conditions object matches everything.
 */
export function matchesRuleConditions(
  request: Pick<RouteInputs, 'model' | 'xTag' | 'maxTokens'>,
  conditions: unknown,
): boolean {
  // null/empty conditions = universal match (catch-all rule). Do not change
  // this to return false — a rule with no conditions is intentionally meant
  // to match every request (e.g. "route all traffic to provider X").
  if (!conditions || typeof conditions !== 'object') return true;
  const c = conditions as RuleConditions;

  if (
    c.model_pattern !== undefined &&
    !minimatch(request.model, c.model_pattern)
  ) {
    return false;
  }

  if (c.tag !== undefined && request.xTag !== c.tag) {
    return false;
  }

  // If request.maxTokens is undefined, all token-based conditions fail
  // silently (the rule is skipped). A request without a token constraint
  // cannot satisfy a token-based rule — this is intentional.
  if (
    c.max_tokens_gt !== undefined &&
    (request.maxTokens === undefined || request.maxTokens <= c.max_tokens_gt)
  ) {
    return false;
  }

  if (
    c.max_tokens_lt !== undefined &&
    (request.maxTokens === undefined || request.maxTokens >= c.max_tokens_lt)
  ) {
    return false;
  }

  return true;
}

function decided(
  provider: string,
  model: string,
  step: RouteStep,
  rule: RoutingRule | null = null,
): RouteOutcome {
  return { kind: 'decided', decision: { provider, model, step, rule } };
}

export function decideRoute(
  input: RouteInputs,
  facts: RouteFacts,
): RouteOutcome {
  // Step 1 — explicit provider override
  if (input.xProvider) {
    return decided(input.xProvider, input.model, 'header');
  }

  // Step 2 — routing rules (tenant-specific + global)
  if (facts.rules === undefined) return { kind: 'need', fact: 'rules' };
  for (const rule of facts.rules) {
    if (matchesRuleConditions(input, rule.conditions)) {
      return decided(rule.targetProvider, rule.targetModel, 'rule', rule);
    }
  }

  // Step 3 — exact model name lookup
  const exactProvider = MODEL_PROVIDER_MAP[input.model];
  if (exactProvider) {
    return decided(exactProvider, input.model, 'exact_model');
  }

  // Step 4 — prefix matching
  for (const entry of MODEL_PREFIX_MAP) {
    if (input.model.startsWith(entry.prefix)) {
      return decided(entry.provider, input.model, 'model_prefix');
    }
  }

  // Step 5 — fallback to first active provider config for this tenant
  if (facts.activeProviders === undefined) {
    return { kind: 'need', fact: 'activeProviders' };
  }
  if (facts.activeProviders.length > 0) {
    return decided(facts.activeProviders[0], input.model, 'fallback');
  }

  return { kind: 'none' };
}
