import { UsageOutcome } from '../metering/usage-event.types';

/** Why a usage charge is 0 µcr. Stored in usage_charges.non_billable_reason. */
export const NON_BILLABLE_REASONS = [
  'pre_output_error',
  'cache_hit',
  'unknown_model',
  'zero_tokens',
  'partial_waived',
  'zero_amount',
] as const;
export type NonBillableReason = (typeof NON_BILLABLE_REASONS)[number];

/**
 * The reason an event is not billable before any price lookup, or null if
 * it may be billed (D12): success, provider_error_midstream and
 * client_disconnected with tokens > 0 are charged for the tokens delivered.
 * A model with no price (unknown_model) is decided after the lookup.
 */
export function nonBillableReasonFor(
  outcome: UsageOutcome,
  promptTokens: number,
  completionTokens: number,
): NonBillableReason | null {
  switch (outcome) {
    case 'provider_error_before_output':
      return 'pre_output_error';
    case 'cache_hit':
      return 'cache_hit';
    case 'success':
    case 'provider_error_midstream':
    case 'client_disconnected':
      return promptTokens + completionTokens > 0 ? null : 'zero_tokens';
  }
}

/**
 * The non-billable reason for an event under the tenant's policy (plan §8,
 * 6a). partial_waived: a midstream provider error the tenant does not pay
 * for (billing_accounts.charge_partial_on_provider_error = false). Disconnects
 * are never waived (D12). null if the event may be billed.
 */
export function chargeBlockReason(
  outcome: UsageOutcome,
  promptTokens: number,
  completionTokens: number,
  chargePartialOnProviderError: boolean,
): NonBillableReason | null {
  const reason = nonBillableReasonFor(outcome, promptTokens, completionTokens);
  if (reason !== null) return reason;
  if (outcome === 'provider_error_midstream' && !chargePartialOnProviderError) {
    return 'partial_waived';
  }
  return null;
}

/** Billing period of an event: the UTC calendar month of its occurred_at. */
export function periodStartOf(occurredAt: Date): Date {
  return new Date(
    Date.UTC(occurredAt.getUTCFullYear(), occurredAt.getUTCMonth(), 1),
  );
}
