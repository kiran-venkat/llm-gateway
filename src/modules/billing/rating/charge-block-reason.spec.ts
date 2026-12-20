import { chargeBlockReason } from './charge-policy';

describe('chargeBlockReason (plan 6a partial_waived policy)', () => {
  it('a midstream error is charged by default (charge_partial_on_provider_error = true)', () => {
    expect(
      chargeBlockReason('provider_error_midstream', 10, 5, true),
    ).toBeNull();
  });

  it('a midstream error is waived when the tenant does not pay partial charges', () => {
    expect(chargeBlockReason('provider_error_midstream', 10, 5, false)).toBe(
      'partial_waived',
    );
  });

  it('a client disconnect is always charged, even when partial charges are waived (D12)', () => {
    expect(chargeBlockReason('client_disconnected', 10, 5, false)).toBeNull();
  });

  it('a success is never waived', () => {
    expect(chargeBlockReason('success', 10, 5, false)).toBeNull();
  });

  it('existing reasons still come first: pre-output error, cache hit, zero tokens', () => {
    expect(chargeBlockReason('provider_error_before_output', 10, 5, true)).toBe(
      'pre_output_error',
    );
    expect(chargeBlockReason('cache_hit', 10, 5, true)).toBe('cache_hit');
    expect(chargeBlockReason('provider_error_midstream', 0, 0, false)).toBe(
      'zero_tokens',
    );
  });
});
