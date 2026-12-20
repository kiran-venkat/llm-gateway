import { nonBillableReasonFor, periodStartOf } from './charge-policy';

describe('charge-policy', () => {
  it.each([
    ['success', 3, 2, null],
    ['success', 3, 0, null],
    ['success', 0, 0, 'zero_tokens'],
    ['provider_error_midstream', 3, 1, null],
    ['provider_error_midstream', 0, 0, 'zero_tokens'],
    ['client_disconnected', 1, 0, null],
    ['client_disconnected', 0, 0, 'zero_tokens'],
    ['provider_error_before_output', 5, 0, 'pre_output_error'],
    ['cache_hit', 5, 5, 'cache_hit'],
  ] as const)('%s with %i/%i tokens → %p', (outcome, p, c, reason) => {
    expect(nonBillableReasonFor(outcome, p, c)).toBe(reason);
  });

  it('period is the UTC calendar month', () => {
    expect(periodStartOf(new Date('2026-12-19T10:00:00Z')).toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
    expect(
      periodStartOf(new Date('2026-11-30T23:59:59.999Z')).toISOString(),
    ).toBe('2026-11-01T00:00:00.000Z');
    // 00:30 on 1 Dec in UTC+05:30 is still November in UTC.
    expect(
      periodStartOf(new Date('2026-12-01T00:30:00+05:30')).toISOString(),
    ).toBe('2026-11-01T00:00:00.000Z');
  });
});
