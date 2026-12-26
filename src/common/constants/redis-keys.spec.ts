import { budgetExceededKey } from './redis-keys';

describe('budgetExceededKey', () => {
  it('is the exact key RateLimitGuard reads and UsageJob sets', () => {
    expect(budgetExceededKey('t-1')).toBe('tenant:t-1:budget:exceeded');
  });
});
