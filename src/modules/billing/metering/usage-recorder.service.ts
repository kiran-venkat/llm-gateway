import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { Response } from 'express';
import { AppLoggerService } from '../../../common/logger/app-logger.service';
import { runAfterResponse } from '../../../common/utils/after-response.util';
import {
  BILLING_SETTLE_QUEUE,
  RECORD_USAGE_EVENT_JOB,
  SETTLE_ENQUEUE_TIMEOUT_MS,
  SETTLE_JOB_ATTEMPTS,
  SETTLE_JOB_BACKOFF_MS,
} from './metering.constants';
import { UsageRater } from '../rating/usage-rater.service';
import { usageEventPayloadHash } from './usage-event-hash.util';
import { RecordResult, UsageEvent } from './usage-event.types';
import { UsageEventsRepository } from './usage-events.repository';

/** What the request path's recordOrRetry() ended up doing. */
export type InlineRecordResult = RecordResult | 'enqueued' | 'lost';

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Writes the billing source of truth: one immutable `usage_events` row per
 * metered gateway request, and (slice 4) its `usage_charges` row, in the
 * same transaction. "Event exists" ⇔ "event rated".
 *
 * What is metered: every request that reaches GatewayService (success,
 * provider error before or after the first token, client disconnect, and
 * gateway errors after auth but before the provider call, such as no
 * provider configured or a decrypt failure), plus every cache hit.
 * NOT metered: requests rejected by guards or validation (401, 403, 429,
 * 400, 402 budget block). No provider call happened, so there is no usage.
 *
 * Idempotency: the row id is the server-generated usageEventId, never the
 * client's X-Request-Id. A replay of the same event is a no-op; the same id
 * with a different payload is kept as a `usage_ingest_conflicts` row (first
 * write wins).
 *
 * Timing: the request path calls recordAfterResponse(), which waits for the
 * response to finish (client has its bytes) and never throws. A DB error
 * hands the event to the `billing-settle` Bull queue (jobId = event id); if
 * Redis is down too, the event is logged as one structured error line and
 * left for the later sweeper / reconciliation slices.
 */
@Injectable()
export class UsageRecorder {
  private readonly logger = new AppLoggerService(UsageRecorder.name);

  constructor(
    private readonly repo: UsageEventsRepository,
    private readonly rater: UsageRater,
    @InjectQueue(BILLING_SETTLE_QUEUE) private readonly settleQueue: Queue,
  ) {}

  /**
   * Insert and rate the event once, in ONE transaction: insert the event;
   * only if it was inserted, rate it (rate card effective at the stored
   * occurred_at, period totals locked and advanced) and insert its charge.
   * A duplicate or conflict changes nothing but the conflict log. Throws on a
   * DB error, rolling everything back (the settle job relies on that to
   * retry). Safe to call any number of times with the same event.
   */
  async record(event: UsageEvent): Promise<RecordResult> {
    const payloadHash = usageEventPayloadHash(event);
    const inserted = await this.repo.transaction(async (tx) => {
      const stored = await this.repo.insertIfAbsent(event, payloadHash, tx);
      if (stored === null) return false;
      await this.rater.chargeEvent(tx, event, stored.occurredAt);
      return true;
    });
    if (inserted) {
      return 'inserted';
    }

    const existing = await this.repo.findPayloadHash(event.id);
    if (existing === null) {
      // ON CONFLICT fired but the row is gone: impossible while the
      // append-only trigger exists. Throw so a retry tries again.
      throw new Error(`usage event ${event.id} conflicted but was not found`);
    }
    if (
      existing.payloadHash === payloadHash &&
      existing.tenantId === event.tenantId
    ) {
      return 'duplicate';
    }

    await this.repo.insertConflict(event, existing.payloadHash, payloadHash);
    this.logger.warn('Usage event id reused with a different payload', {
      usageEventId: event.id,
      tenantId: event.tenantId,
      existingTenantId: existing.tenantId,
      existingPayloadHash: existing.payloadHash,
      incomingPayloadHash: payloadHash,
    });
    return 'conflict';
  }

  /**
   * Request-path entry point: record the event after the response has been
   * sent. Returns immediately; never throws.
   */
  recordAfterResponse(res: Response, event: UsageEvent): void {
    runAfterResponse(res, () => {
      void this.recordOrRetry(event);
    });
  }

  /**
   * record(), falling back to the settle queue on any error, and to a
   * structured error log if the enqueue fails too. Never throws.
   */
  async recordOrRetry(event: UsageEvent): Promise<InlineRecordResult> {
    try {
      return await this.record(event);
    } catch (recordErr: unknown) {
      this.logger.warn('Inline usage event insert failed; queued for retry', {
        usageEventId: event.id,
        tenantId: event.tenantId,
        error: messageOf(recordErr),
      });
      try {
        await this.enqueueRetry(event);
        return 'enqueued';
      } catch (enqueueErr: unknown) {
        this.logger.error('usage_event_lost', {
          usageEventId: event.id,
          tenantId: event.tenantId,
          recordError: messageOf(recordErr),
          enqueueError: messageOf(enqueueErr),
          usageEvent: event,
        });
        return 'lost';
      }
    }
  }

  private async enqueueRetry(event: UsageEvent): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('billing-settle enqueue timed out')),
        SETTLE_ENQUEUE_TIMEOUT_MS,
      );
      timer.unref();
    });
    try {
      await Promise.race([
        this.settleQueue.add(RECORD_USAGE_EVENT_JOB, event, {
          jobId: event.id,
          attempts: SETTLE_JOB_ATTEMPTS,
          backoff: { type: 'exponential', delay: SETTLE_JOB_BACKOFF_MS },
          removeOnComplete: true,
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
