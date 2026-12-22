import { StreamOutcome, StreamOutcomeKind } from '../../stream/stream.service';
import {
  UsageEvent,
  UsageEventSource,
  UsageOutcome,
} from './usage-event.types';

/** usage_events.outcome for each way a stream can end. */
export const STREAM_OUTCOME_TO_USAGE_OUTCOME: Record<
  StreamOutcomeKind,
  UsageOutcome
> = {
  success: 'success',
  error_before_output: 'provider_error_before_output',
  error_midstream: 'provider_error_midstream',
  client_disconnected: 'client_disconnected',
};

export interface MeteredTokens {
  promptTokens: number;
  completionTokens: number;
  usageSource: UsageEventSource;
}

/** Tokens and their source for a stream, as StreamService measured them. */
export function streamTokens(outcome: StreamOutcome): MeteredTokens {
  const { promptTokens, completionTokens } = outcome.usage;
  return {
    promptTokens,
    completionTokens,
    usageSource:
      promptTokens + completionTokens === 0 ? 'none' : outcome.usageSource,
  };
}

/**
 * A non-streamed call that failed before output: the prompt estimate the
 * analytics row also records, or 0 / `none` if no provider call was made.
 */
export function preOutputFailureTokens(
  estimatedPromptTokens: number,
): MeteredTokens {
  return estimatedPromptTokens > 0
    ? {
        promptTokens: estimatedPromptTokens,
        completionTokens: 0,
        usageSource: 'estimated',
      }
    : { promptTokens: 0, completionTokens: 0, usageSource: 'none' };
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** Tokens of a cache hit: the cached response's provider usage, if present. */
export function cacheHitTokens(cached: {
  promptTokens?: unknown;
  completionTokens?: unknown;
}): MeteredTokens {
  if (isCount(cached.promptTokens) && isCount(cached.completionTokens)) {
    return {
      promptTokens: cached.promptTokens,
      completionTokens: cached.completionTokens,
      usageSource: 'provider',
    };
  }
  return { promptTokens: 0, completionTokens: 0, usageSource: 'none' };
}

/** Float USD (today's CostCalculator) → integer micro-USD; 0 if unknown. */
export function toUsdMicros(costUsd: number): number {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return 0;
  return Math.round(costUsd * 1_000_000);
}

/** Column widths of the usage_events text columns that take request input. */
const MAX_LENGTH = {
  provider: 50,
  model: 100,
  requestedModel: 100,
  clientRequestId: 128,
} as const;

export interface UsageEventInput extends Omit<
  UsageEvent,
  'clientRequestId' | 'occurredAt' | 'completedAt'
> {
  clientRequestId?: string | null;
  occurredAt: Date;
  /** Defaults to now. */
  completedAt?: Date;
}

/**
 * Build a UsageEvent: ISO timestamps, and request-derived strings cut to
 * their column widths so an over-long model name can never make the insert
 * fail (and the event be lost).
 */
export function buildUsageEvent(input: UsageEventInput): UsageEvent {
  const clip = (value: string, max: number): string => value.slice(0, max);
  return {
    ...input,
    provider: clip(input.provider, MAX_LENGTH.provider),
    model: clip(input.model, MAX_LENGTH.model),
    requestedModel: clip(input.requestedModel, MAX_LENGTH.requestedModel),
    clientRequestId:
      input.clientRequestId == null
        ? null
        : clip(input.clientRequestId, MAX_LENGTH.clientRequestId),
    occurredAt: input.occurredAt.toISOString(),
    completedAt: (input.completedAt ?? new Date()).toISOString(),
  };
}
