import { UsageOutcome } from '../metering/usage-event.types';

/** Why a usage charge is 0 µcr. Stored in usage_charges.non_billable_reason. */
export const NON_BILLABLE_REASONS = [
  'pre_output_error',
  'cache_hit',
  'unknown_model',
  'zero_tokens',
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

/** Billing period of an event: the UTC calendar month of its occurred_at. */
export function periodStartOf(occurredAt: Date): Date {
  return new Date(
    Date.UTC(occurredAt.getUTCFullYear(), occurredAt.getUTCMonth(), 1),
  );
}
