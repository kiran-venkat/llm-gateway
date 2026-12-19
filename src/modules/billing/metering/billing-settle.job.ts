import { Process, Processor } from '@nestjs/bull';
import { Job } from 'bull';
import {
  BILLING_SETTLE_QUEUE,
  RECORD_USAGE_EVENT_JOB,
} from './metering.constants';
import { RecordResult, UsageEvent } from './usage-event.types';
import { UsageRecorder } from './usage-recorder.service';

/**
 * Retry path for usage events the inline insert could not write. Calls the
 * same idempotent record(); a DB error throws, so Bull retries with
 * exponential backoff (10 attempts from 1s, set by UsageRecorder).
 */
@Processor(BILLING_SETTLE_QUEUE)
export class BillingSettleJob {
  constructor(private readonly recorder: UsageRecorder) {}

  @Process(RECORD_USAGE_EVENT_JOB)
  async process(job: Job<UsageEvent>): Promise<RecordResult> {
    return this.recorder.record(job.data);
  }
}
