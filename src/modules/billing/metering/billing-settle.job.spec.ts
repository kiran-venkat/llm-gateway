import { Job } from 'bull';
import { BillingSettleJob } from './billing-settle.job';
import { UsageEvent } from './usage-event.types';
import { UsageRecorder } from './usage-recorder.service';

describe('BillingSettleJob', () => {
  const event = { id: 'e1' } as UsageEvent;

  it('records the job payload with the same idempotent record()', async () => {
    const recorder = { record: jest.fn().mockResolvedValue('duplicate') };
    const job = new BillingSettleJob(recorder as unknown as UsageRecorder);
    await expect(job.process({ data: event } as Job<UsageEvent>)).resolves.toBe(
      'duplicate',
    );
    expect(recorder.record).toHaveBeenCalledWith(event);
  });

  it('rethrows a DB error so Bull retries', async () => {
    const recorder = {
      record: jest.fn().mockRejectedValue(new Error('db down')),
    };
    const job = new BillingSettleJob(recorder as unknown as UsageRecorder);
    await expect(
      job.process({ data: event } as Job<UsageEvent>),
    ).rejects.toThrow('db down');
  });
});
