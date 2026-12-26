import type { Redis } from 'ioredis';
import { BudgetCheckerService, BudgetSnapshot } from './budget-checker.service';
import { BudgetFlagService } from './budget-flag.service';

const TENANT = 'tenant-1';

function setup(status: BudgetSnapshot['status']): {
  svc: BudgetFlagService;
  redis: { set: jest.Mock; del: jest.Mock };
} {
  const checker = {
    getBudgetSnapshot: jest.fn(async () => ({
      monthlyBudgetUsd: 10,
      monthToDateSpendUsd: 10,
      pct: 100,
      status,
    })),
  };
  const redis = { set: jest.fn(async () => 'OK'), del: jest.fn(async () => 1) };
  return {
    svc: new BudgetFlagService(
      checker as unknown as BudgetCheckerService,
      redis as unknown as Redis,
    ),
    redis,
  };
}

describe('BudgetFlagService.refresh', () => {
  it('exceeded → SET the flag with a month-end TTL', async () => {
    const { svc, redis } = setup('exceeded');
    await expect(svc.refresh(TENANT)).resolves.toBe('set');
    expect(redis.set).toHaveBeenCalledWith(
      'tenant:tenant-1:budget:exceeded',
      '1',
      'EX',
      expect.any(Number),
    );
    const ttl = redis.set.mock.calls[0][3] as number;
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(31 * 24 * 3600);
    expect(redis.del).not.toHaveBeenCalled();
  });

  it.each(['ok', 'warning', 'no_budget'] as const)(
    '%s → DEL the flag',
    async (status) => {
      const { svc, redis } = setup(status);
      await expect(svc.refresh(TENANT)).resolves.toBe('cleared');
      expect(redis.del).toHaveBeenCalledWith('tenant:tenant-1:budget:exceeded');
      expect(redis.set).not.toHaveBeenCalled();
    },
  );
});
