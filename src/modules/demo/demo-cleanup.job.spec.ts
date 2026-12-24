import { Queue } from 'bull';
import { AppConfigService, DemoConfig } from '../../config/config.service';
import { DemoRepository } from './demo.repository';
import { DEMO_PURGE_BATCH_LIMIT, DemoCleanupJob } from './demo-cleanup.job';

const NOW = new Date('2026-12-24T12:00:00.000Z');

function setup(cfg: Partial<DemoConfig> = {}) {
  const config = {
    getDemoConfig: () => ({ enabled: true, retentionHours: 24, ...cfg }),
  } as unknown as AppConfigService;
  const repo = {
    findDemoTenantsCreatedBefore: jest.fn().mockResolvedValue([]),
    purgeTenant: jest.fn().mockResolvedValue(true),
    deleteSessionsBefore: jest.fn().mockResolvedValue(0),
  };
  const queue = { add: jest.fn().mockResolvedValue(undefined) };
  const job = new DemoCleanupJob(
    repo as unknown as DemoRepository,
    config,
    queue as unknown as Queue,
  );
  return { job, repo, queue };
}

describe('DemoCleanupJob', () => {
  it('purges demo tenants older than DEMO_RETENTION_HOURS', async () => {
    const { job, repo } = setup();
    repo.findDemoTenantsCreatedBefore.mockResolvedValue(['a', 'b']);

    const result = await job.runOnce(NOW);

    expect(repo.findDemoTenantsCreatedBefore).toHaveBeenCalledWith(
      new Date('2026-12-23T12:00:00.000Z'),
      DEMO_PURGE_BATCH_LIMIT,
    );
    expect(repo.purgeTenant.mock.calls).toEqual([['a'], ['b']]);
    expect(result.tenantsPurged).toBe(2);
  });

  it('keeps session rows for at least 48 hours (the caps need today)', async () => {
    const { job, repo } = setup({ retentionHours: 1 });
    await job.runOnce(NOW);
    expect(repo.deleteSessionsBefore).toHaveBeenCalledWith(
      new Date('2026-12-22T12:00:00.000Z'),
    );
  });

  it('uses the retention when it is longer than 48 hours', async () => {
    const { job, repo } = setup({ retentionHours: 72 });
    await job.runOnce(NOW);
    expect(repo.deleteSessionsBefore).toHaveBeenCalledWith(
      new Date('2026-12-21T12:00:00.000Z'),
    );
  });

  it('carries on when one purge fails, and does not count it', async () => {
    const { job, repo } = setup();
    repo.findDemoTenantsCreatedBefore.mockResolvedValue(['a', 'b', 'c']);
    repo.purgeTenant
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(false);

    const result = await job.runOnce(NOW);

    expect(repo.purgeTenant).toHaveBeenCalledTimes(3);
    expect(result.tenantsPurged).toBe(1);
  });

  it('queues a run at boot only when DEMO_MODE is on', async () => {
    const on = setup();
    await on.job.onApplicationBootstrap();
    expect(on.queue.add).toHaveBeenCalledTimes(1);

    const off = setup({ enabled: false });
    await off.job.onApplicationBootstrap();
    expect(off.queue.add).not.toHaveBeenCalled();
  });
});
