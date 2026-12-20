import { Injectable } from '@nestjs/common';
import { InjectQueue, Process, Processor } from '@nestjs/bull';
import { Cron } from '@nestjs/schedule';
import { Job, Queue } from 'bull';
import { AppLoggerService } from '../../../common/logger/app-logger.service';
import { releasePostings } from '../ledger/journal-shapes';
import { LedgerService } from '../ledger/ledger.service';
import { ReservationRepository } from './reservation.repository';

export const RESERVATION_SWEEP_QUEUE = 'reservation-sweep';
export const RESERVATION_SWEEP_JOB = 'sweep';
/** Expired reservations handled per run; the next minute takes the rest. */
export const SWEEP_BATCH_LIMIT = 500;

/**
 * Releases reservations whose event never arrived (plan §4.7): a held
 * reservation past expires_at becomes `expired`, and its reserved credits go
 * back to available. A cron (every minute) enqueues a Bull job; the processor
 * calls sweepOnce(), which is also exposed for tests.
 *
 * Each reservation is one transaction in lock order: the tenant's accounts
 * (sorted), then the reservation FOR UPDATE SKIP LOCKED, re-checked as held.
 * A settle that got there first wins; the sweep then skips it.
 */
@Processor(RESERVATION_SWEEP_QUEUE)
@Injectable()
export class ReservationSweeper {
  private readonly logger = new AppLoggerService(ReservationSweeper.name);

  constructor(
    private readonly repo: ReservationRepository,
    private readonly ledger: LedgerService,
    @InjectQueue(RESERVATION_SWEEP_QUEUE) private readonly queue: Queue,
  ) {}

  @Cron('* * * * *')
  async schedule(): Promise<void> {
    await this.queue.add(RESERVATION_SWEEP_JOB, {}, { removeOnComplete: true });
  }

  @Process(RESERVATION_SWEEP_JOB)
  async process(_job: Job): Promise<number> {
    return this.sweepOnce();
  }

  /** Expire and release up to SWEEP_BATCH_LIMIT overdue reservations. */
  async sweepOnce(): Promise<number> {
    const candidates = await this.repo.findExpiredHeld(SWEEP_BATCH_LIMIT);
    let expired = 0;
    for (const candidate of candidates) {
      if (await this.expireOne(candidate.id, candidate.tenantId)) expired += 1;
    }
    if (candidates.length > 0) {
      this.logger.log('Reservation sweep', {
        candidates: candidates.length,
        expired,
      });
    }
    return expired;
  }

  private async expireOne(id: string, tenantId: string): Promise<boolean> {
    return this.repo.transaction(async (tx) => {
      await this.repo.lockTenantAccounts(tx, tenantId);
      const held = await this.repo.lockExpiredHeld(tx, id);
      if (held === null) return false;
      await this.ledger.post(tx, {
        tenantId,
        kind: 'release',
        idempotencyKey: `expire:${id}`,
        postings: releasePostings(held.amountUcr),
        reference: { type: 'reservation', id },
      });
      await this.repo.resolve(tx, id, 'expired', 0n);
      return true;
    });
  }
}
