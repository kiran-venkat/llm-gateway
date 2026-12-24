import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue, Process, Processor } from '@nestjs/bull';
import { Cron } from '@nestjs/schedule';
import { Job, Queue } from 'bull';
import { AppConfigService } from '../../config/config.service';
import { AppLoggerService } from '../../common/logger/app-logger.service';
import { DemoRepository } from './demo.repository';

export const DEMO_CLEANUP_QUEUE = 'demo-cleanup';
export const DEMO_CLEANUP_JOB = 'purge';
/** Demo tenants purged per run; the next run takes the rest. */
export const DEMO_PURGE_BATCH_LIMIT = 200;
/** Session rows (salted IP hashes) are kept at least this long for the caps. */
export const DEMO_SESSION_ROW_MIN_HOURS = 48;

export interface DemoCleanupResult {
  tenantsPurged: number;
  sessionsDeleted: number;
}

/**
 * Deletes demo tenants older than DEMO_RETENTION_HOURS, with all their rows
 * (demo_purge_tenant() in Postgres: usage events, charges, journal entries,
 * postings, ledger accounts, requests, keys, provider config). Same shape as
 * the reservation sweeper: a cron enqueues a Bull job (one runner even with
 * several instances); the processor calls runOnce(), also used by tests.
 *
 * Why deleting ledger rows is consistent with the append-only ledger (D14):
 * the tenant itself is removed, together with every event, charge, entry and
 * account that refers to it, in one transaction. No other tenant's history
 * changes, so the invariants (which are all per entry, account or tenant)
 * have nothing left to disagree about. The database allows these DELETEs only
 * inside demo_purge_tenant() and only for tenants created with isDemo, which
 * cannot be set later; real tenants keep the full append-only guarantees.
 *
 * Free hosting sleeps when idle, so a run is also queued at boot.
 */
@Processor(DEMO_CLEANUP_QUEUE)
@Injectable()
export class DemoCleanupJob implements OnApplicationBootstrap {
  private readonly logger = new AppLoggerService(DemoCleanupJob.name);

  constructor(
    private readonly repo: DemoRepository,
    private readonly config: AppConfigService,
    @InjectQueue(DEMO_CLEANUP_QUEUE) private readonly queue: Queue,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.config.getDemoConfig().enabled) return;
    await this.schedule();
  }

  // Runs even with DEMO_MODE off, so turning the demo off still removes its
  // tenants. With no demo tenants it is one indexed query.
  @Cron('*/15 * * * *')
  async schedule(): Promise<void> {
    await this.queue.add(
      DEMO_CLEANUP_JOB,
      {},
      { removeOnComplete: true, removeOnFail: 100 },
    );
  }

  @Process(DEMO_CLEANUP_JOB)
  async process(_job: Job): Promise<DemoCleanupResult> {
    return this.runOnce();
  }

  async runOnce(now: Date = new Date()): Promise<DemoCleanupResult> {
    const { retentionHours } = this.config.getDemoConfig();
    const tenantCutoff = new Date(now.getTime() - retentionHours * 3_600_000);
    const ids = await this.repo.findDemoTenantsCreatedBefore(
      tenantCutoff,
      DEMO_PURGE_BATCH_LIMIT,
    );
    let tenantsPurged = 0;
    for (const id of ids) {
      try {
        if (await this.repo.purgeTenant(id)) tenantsPurged += 1;
      } catch (err: unknown) {
        // One bad tenant must not block the rest; it is retried next run.
        this.logger.error(`Demo purge failed for tenant ${id}`, err);
      }
    }

    const sessionHours = Math.max(retentionHours, DEMO_SESSION_ROW_MIN_HOURS);
    const sessionsDeleted = await this.repo.deleteSessionsBefore(
      new Date(now.getTime() - sessionHours * 3_600_000),
    );

    if (tenantsPurged > 0 || sessionsDeleted > 0) {
      this.logger.log('Demo cleanup', { tenantsPurged, sessionsDeleted });
    }
    return { tenantsPurged, sessionsDeleted };
  }
}
