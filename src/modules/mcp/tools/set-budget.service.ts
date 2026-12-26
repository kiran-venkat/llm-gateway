import { Injectable } from '@nestjs/common';
import { InjectRedis } from '@nestjs-modules/ioredis';
import { Redis } from 'ioredis';
import { randomUUID } from 'crypto';
import { AppLoggerService } from '../../../common/logger/app-logger.service';
import { AppConfigService } from '../../../config/config.service';
import { ApiKeysRepository } from '../../api-keys/api-keys.repository';
import {
  BudgetCheckerService,
  classifyBudget,
} from '../../usage/budget-checker.service';
import { BudgetFlagService } from '../../usage/budget-flag.service';
import {
  CONFIRM_NONCE_TTL_SECONDS,
  CONFIRM_TOKEN_TTL_SECONDS,
  SCOPE_BUDGET_WRITE,
  mcpConfirmNonceKey,
} from '../mcp.constants';
import { McpToolError } from '../mcp-errors';
import { McpRepository } from '../mcp.repository';
import { AuditTicket, McpCallContext } from '../mcp-tool-runner.service';
import {
  CONFIRM_TOKEN_VERSION,
  signConfirmToken,
  verifyConfirmToken,
} from '../utils/confirm-token.util';
import {
  BudgetStatusValue,
  SetBudgetInput,
  SetBudgetOutput,
} from './tool-schemas';

/** True if the key may change the budget: holds budget:write, not a demo tenant. */
export function canWriteBudget(
  ctx: Pick<McpCallContext, 'isDemo'>,
  scopes: readonly string[] | null,
): boolean {
  return !ctx.isDemo && scopes !== null && scopes.includes(SCOPE_BUDGET_WRITE);
}

/**
 * set_budget: the one guarded write (docs/plans/mcp.md, tool 6).
 *
 *   permission  → forbidden (no budget:write scope, or a demo tenant)
 *   secret      → writes_disabled (MCP_CONFIRM_SECRET unset)
 *   no token    → dry run: writes nothing but the audit row, returns a token
 *   with token  → verify (signature, exp, binding) → single-use nonce →
 *                 compare-and-set + audit row in one transaction → refresh
 *                 the budget-exceeded flag so enforcement sees the change.
 */
@Injectable()
export class SetBudgetService {
  private readonly logger = new AppLoggerService(SetBudgetService.name);

  constructor(
    private readonly config: AppConfigService,
    private readonly apiKeys: ApiKeysRepository,
    private readonly budgetChecker: BudgetCheckerService,
    private readonly budgetFlag: BudgetFlagService,
    private readonly repo: McpRepository,
    @InjectRedis() private readonly redis: Redis,
  ) {}

  async run(
    input: SetBudgetInput,
    ctx: McpCallContext,
    ticket: AuditTicket,
    now: Date = new Date(),
  ): Promise<SetBudgetOutput> {
    await this.assertPermitted(ctx);
    const secret = this.config.getMcpConfirmSecret();
    if (secret === undefined) {
      throw new McpToolError(
        'writes_disabled',
        'Budget changes over MCP are disabled on this server (MCP_CONFIRM_SECRET is not set).',
      );
    }
    return input.confirmToken === undefined
      ? this.dryRun(input.monthlyBudgetUsd, ctx, secret, now)
      : this.apply(
          input.monthlyBudgetUsd,
          input.confirmToken,
          ctx,
          ticket,
          secret,
          now,
        );
  }

  private async assertPermitted(ctx: McpCallContext): Promise<void> {
    if (ctx.isDemo) {
      throw new McpToolError(
        'forbidden',
        'Demo tenants cannot change their budget.',
      );
    }
    // Read fresh from the DB (not the auth cache), scoped by tenant.
    const key = await this.apiKeys.findById(ctx.tenantId, ctx.apiKeyId);
    if (!key || !key.isActive || !canWriteBudget(ctx, key.scopes)) {
      throw new McpToolError(
        'forbidden',
        `This API key lacks the '${SCOPE_BUDGET_WRITE}' scope.`,
      );
    }
  }

  private async dryRun(
    proposed: number | null,
    ctx: McpCallContext,
    secret: string,
    now: Date,
  ): Promise<SetBudgetOutput> {
    const snap = await this.budgetChecker.getBudgetSnapshot(ctx.tenantId);
    const projectedStatus: BudgetStatusValue =
      proposed === null
        ? 'no_budget'
        : classifyBudget(snap.monthToDateSpendUsd, proposed).status;
    const exp = Math.floor(now.getTime() / 1000) + CONFIRM_TOKEN_TTL_SECONDS;
    const confirmToken = signConfirmToken(
      {
        v: CONFIRM_TOKEN_VERSION,
        tenantId: ctx.tenantId,
        apiKeyId: ctx.apiKeyId,
        proposed,
        previous: snap.monthlyBudgetUsd,
        nonce: randomUUID(),
        exp,
      },
      secret,
    );
    return {
      applied: false,
      currentMonthlyBudgetUsd: snap.monthlyBudgetUsd,
      proposedMonthlyBudgetUsd: proposed,
      monthToDateSpendUsd: snap.monthToDateSpendUsd,
      projectedStatus,
      confirmToken,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  private async apply(
    proposed: number | null,
    token: string,
    ctx: McpCallContext,
    ticket: AuditTicket,
    secret: string,
    now: Date,
  ): Promise<SetBudgetOutput> {
    // Steps 1-3: signature, expiry, binding to this caller and value.
    const verified = verifyConfirmToken(token, secret, {
      tenantId: ctx.tenantId,
      apiKeyId: ctx.apiKeyId,
      proposed,
      nowSeconds: Math.floor(now.getTime() / 1000),
    });
    if (!verified.ok) {
      this.logger.warn('set_budget confirm token rejected', {
        tenantId: ctx.tenantId,
        requestId: ctx.requestId ?? undefined,
        reason: verified.reason,
      });
      throw new McpToolError(
        verified.code,
        verified.code === 'confirm_expired'
          ? 'The confirm token has expired. Run the dry run again.'
          : 'The confirm token is not valid for this key and value. Run the dry run again.',
      );
    }
    const { nonce, previous } = verified.payload;

    // Step 4: single use.
    const first = await this.redis.set(
      mcpConfirmNonceKey(ctx.tenantId, nonce),
      '1',
      'EX',
      CONFIRM_NONCE_TTL_SECONDS,
      'NX',
    );
    if (first === null) {
      throw new McpToolError(
        'confirm_replayed',
        'This confirm token was already used. Run the dry run again.',
      );
    }

    // Step 5: compare-and-set together with this call's audit row.
    const applied = await this.repo.compareAndSetBudget({
      tenantId: ctx.tenantId,
      previous,
      proposed,
      audit: ticket.okRow(),
    });
    if (!applied) {
      throw new McpToolError(
        'budget_changed',
        'The budget changed after the dry run. Run the dry run again.',
      );
    }
    ticket.markCommitted();

    // Enforcement reads the Redis budget-exceeded flag: recompute it now.
    // The change is committed and audited, so a Redis error is logged, not
    // reported as a failed call.
    try {
      await this.budgetFlag.refresh(ctx.tenantId);
    } catch (err: unknown) {
      this.logger.error('Budget flag refresh failed after set_budget', {
        tenantId: ctx.tenantId,
        requestId: ctx.requestId ?? undefined,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    return {
      applied: true,
      previousMonthlyBudgetUsd: previous,
      currentMonthlyBudgetUsd: proposed,
      auditId: ticket.id,
    };
  }
}
