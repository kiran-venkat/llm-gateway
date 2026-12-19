/** Bull v4 queue that retries usage events the inline insert could not write. */
export const BILLING_SETTLE_QUEUE = 'billing-settle';
export const RECORD_USAGE_EVENT_JOB = 'record-usage-event';

export const SETTLE_JOB_ATTEMPTS = 10;
export const SETTLE_JOB_BACKOFF_MS = 1_000;
/** A Redis that is down can make queue.add() hang; give up after this. */
export const SETTLE_ENQUEUE_TIMEOUT_MS = 2_000;
