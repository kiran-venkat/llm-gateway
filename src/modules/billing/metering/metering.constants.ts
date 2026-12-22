/** Bull v4 queue that retries usage events the inline insert could not write. */
export const BILLING_SETTLE_QUEUE = 'billing-settle';
export const RECORD_USAGE_EVENT_JOB = 'record-usage-event';

export const SETTLE_JOB_ATTEMPTS = 10;
export const SETTLE_JOB_BACKOFF_MS = 1_000;
/** A Redis that is down can make queue.add() hang; give up after this. */
export const SETTLE_ENQUEUE_TIMEOUT_MS = 2_000;

/**
 * record() is one interactive transaction (event + period totals + charge).
 * Many events for one tenant/model queue on the same usage_period_totals
 * row lock, so allow a generous wait for a pooled connection.
 */
export const RECORD_TX_MAX_WAIT_MS = 10_000;
export const RECORD_TX_TIMEOUT_MS = 15_000;
