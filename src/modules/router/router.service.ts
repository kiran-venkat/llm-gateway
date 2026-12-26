import { Injectable } from '@nestjs/common';
import { RoutingRule } from '@prisma/client';
import { GatewayRequest } from '../../common/dto/gateway-request.dto';
import { GatewayError } from '../../common/dto/gateway-error.dto';
import { RoutingDecision } from '../../common/interfaces/routing-decision.interface';
import { ProviderConfigsRepository } from '../providers/provider-configs.repository';
import { RouterRepository } from './router.repository';
import {
  RouteDecision,
  RouteFacts,
  RouteInputs,
  decideRoute,
  matchesRuleConditions,
} from './route-decision';

/**
 * Extended GatewayRequest fields used only by the router.
 * These are set by the controller before calling resolve() and are not
 * forwarded to provider adapters.
 */
export interface RouterRequest extends GatewayRequest {
  /** Optional explicit provider override from x-provider header */
  xProvider?: string;
  /** Optional tag for rule matching, from x-tag header */
  xTag?: string;
}

export type { RouteDecision, RouteInputs, RouteStep } from './route-decision';

@Injectable()
export class RouterService {
  constructor(
    private readonly routerRepo: RouterRepository,
    private readonly providerConfigsRepo: ProviderConfigsRepository,
  ) {}

  /**
   * Resolve which provider and model to use for this request.
   *
   * Resolution order (first match wins):
   *   1. Explicit x-provider header override
   *   2. Tenant + global routing rules (priority ASC)
   *   3. Exact model name lookup (MODEL_PROVIDER_MAP)
   *   4. Model prefix matching (MODEL_PREFIX_MAP)
   *   5. Fallback to first active provider config for the tenant
   */
  async resolve(
    request: RouterRequest,
    tenantId: string,
  ): Promise<RoutingDecision> {
    const decision = await this.explain(request, tenantId);
    if (!decision) {
      // No path found
      const err: GatewayError = {
        code: 'unknown',
        message: `No provider could be resolved for model '${request.model}'. Configure a provider via POST /api/v1/providers.`,
        provider: '',
        retryable: false,
        statusCode: 400,
      };
      throw err;
    }
    return {
      provider: decision.provider,
      model: decision.model,
      ...(decision.rule !== null && { ruleId: decision.rule.id }),
    };
  }

  /**
   * The routing decision with the step that made it and the matched rule,
   * or null when no route resolves. Same code as resolve() (which delegates
   * here), so the MCP simulate_route tool explains exactly what the gateway
   * would do. Reads only: the rules and, if needed, the tenant's active
   * provider configs, each loaded lazily and at most once, as before.
   */
  async explain(
    input: RouteInputs,
    tenantId: string,
  ): Promise<RouteDecision | null> {
    const facts: RouteFacts = {};
    for (;;) {
      const outcome = decideRoute(input, facts);
      if (outcome.kind === 'decided') return outcome.decision;
      if (outcome.kind === 'none') return null;
      if (outcome.fact === 'rules') {
        if (facts.rules !== undefined) throw new Error('rules already loaded');
        facts.rules = await this.routerRepo.findRulesForTenant(tenantId);
      } else {
        if (facts.activeProviders !== undefined) {
          throw new Error('active providers already loaded');
        }
        const configs =
          await this.providerConfigsRepo.findActiveByTenant(tenantId);
        facts.activeProviders = configs.map((c) => c.provider);
      }
    }
  }

  /**
   * Routing rules for the tenant (tenant + global), in evaluation order.
   * Active only: the exact query resolve() uses. includeInactive: also the
   * inactive ones, same filter and order otherwise.
   */
  async listRules(
    tenantId: string,
    includeInactive: boolean,
  ): Promise<RoutingRule[]> {
    return includeInactive
      ? this.routerRepo.findAllRulesForTenant(tenantId)
      : this.routerRepo.findRulesForTenant(tenantId);
  }

  /**
   * Evaluate a rule's JSONB conditions against the current request.
   * All present conditions must match (AND logic).
   * An empty/null conditions object matches everything.
   */
  matchesConditions(request: RouterRequest, conditions: unknown): boolean {
    return matchesRuleConditions(request, conditions);
  }

  /** Used in tests and the gateway controller to evaluate a single rule */
  matchesRule(request: RouterRequest, rule: RoutingRule): boolean {
    return this.matchesConditions(request, rule.conditions);
  }
}
