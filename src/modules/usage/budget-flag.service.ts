import { Injectable } from '@nestjs/common';
import { InjectRedis } from '@nestjs-modules/ioredis';
import { Redis } from 'ioredis';
import { budgetExceededKey } from '../../common/constants/redis-keys';
import {
  BudgetCheckerService,
  secondsUntilEndOfMonth,
} from './budget-checker.service';

/**
 * Keeps the Redis budget-exceeded flag in step with a budget that just
 * changed (MCP set_budget). Enforcement (RateLimitGuard) only reads the flag,
 * and UsageJob only sets it after a request, so without this a raised budget
 * would stay blocked until month end and a lowered one would only block after
 * the next request. Recomputes with the same thresholds as UsageJob: sets the
 * flag (TTL = rest of the month) when exceeded, deletes it otherwise.
 * The auth cache carries no budget state, so it needs no invalidation.
 */
@Injectable()
export class BudgetFlagService {
  constructor(
    private readonly budgetChecker: BudgetCheckerService,
    @InjectRedis() private readonly redis: Redis,
  ) {}

  async refresh(tenantId: string): Promise<'set' | 'cleared'> {
    const snapshot = await this.budgetChecker.getBudgetSnapshot(tenantId);
    const key = budgetExceededKey(tenantId);
    if (snapshot.status === 'exceeded') {
      await this.redis.set(key, '1', 'EX', secondsUntilEndOfMonth());
      return 'set';
    }
    await this.redis.del(key);
    return 'cleared';
  }
}
