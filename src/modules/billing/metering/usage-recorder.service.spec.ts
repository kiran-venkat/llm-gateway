import { EventEmitter } from 'events';
import { Queue } from 'bull';
import { Response } from 'express';
import { AppLoggerService } from '../../../common/logger/app-logger.service';
import {
  RECORD_USAGE_EVENT_JOB,
  SETTLE_ENQUEUE_TIMEOUT_MS,
} from './metering.constants';
import { SettlementService } from '../settlement/settlement.service';
import { usageEventPayloadHash } from './usage-event-hash.util';
import { UsageEvent } from './usage-event.types';
import { UsageEventsRepository } from './usage-events.repository';
import { UsageRecorder } from './usage-recorder.service';

const EVENT: UsageEvent = {
  id: '0b6f8a4e-9c1d-4c55-8f0e-5a7d2b3c4d5e',
  tenantId: '11111111-1111-4111-8111-111111111111',
  apiKeyId: '22222222-2222-4222-8222-222222222222',
  clientRequestId: null,
  provider: 'mock',
  model: 'mock-small',
  requestedModel: 'mock-small',
  stream: false,
  cacheHit: false,
  outcome: 'success',
  promptTokens: 3,
  completionTokens: 2,
  usageSource: 'provider',
  occurredAt: '2026-12-19T10:00:00.000Z',
  completedAt: '2026-12-19T10:00:00.100Z',
  providerCostUsdMicros: 7,
};
const HASH = usageEventPayloadHash(EVENT);

describe('UsageRecorder', () => {
  let repo: jest.Mocked<
    Pick<
      UsageEventsRepository,
      'insertIfAbsent' | 'findPayloadHash' | 'insertConflict' | 'transaction'
    >
  >;
  let settlement: { settle: jest.Mock };
  const TX = { tx: true };
  const STORED = { occurredAt: new Date(EVENT.occurredAt) };
  let queue: { add: jest.Mock };
  let recorder: UsageRecorder;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    repo = {
      insertIfAbsent: jest.fn().mockResolvedValue(STORED),
      findPayloadHash: jest.fn(),
      insertConflict: jest.fn().mockResolvedValue(true),
      transaction: jest.fn(<T>(fn: (tx: unknown) => Promise<T>) => fn(TX)),
    } as unknown as typeof repo;
    settlement = { settle: jest.fn().mockResolvedValue(undefined) };
    queue = { add: jest.fn().mockResolvedValue({ id: EVENT.id }) };
    recorder = new UsageRecorder(
      repo as unknown as UsageEventsRepository,
      settlement as unknown as SettlementService,
      queue as unknown as Queue,
    );
    warn = jest
      .spyOn(AppLoggerService.prototype, 'warn')
      .mockImplementation(() => undefined);
    error = jest
      .spyOn(AppLoggerService.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('record()', () => {
    it('inserts with the canonical payload hash and rates in the same transaction → inserted', async () => {
      await expect(recorder.record(EVENT)).resolves.toBe('inserted');
      expect(repo.transaction).toHaveBeenCalledTimes(1);
      expect(repo.insertIfAbsent).toHaveBeenCalledWith(EVENT, HASH, TX);
      // Rated with the STORED occurred_at, on the same transaction client.
      expect(settlement.settle).toHaveBeenCalledWith(
        TX,
        EVENT,
        STORED.occurredAt,
      );
      expect(repo.findPayloadHash).not.toHaveBeenCalled();
    });

    it('a duplicate is never rated', async () => {
      repo.insertIfAbsent.mockResolvedValue(null);
      repo.findPayloadHash.mockResolvedValue({
        tenantId: EVENT.tenantId,
        payloadHash: HASH,
      });
      await expect(recorder.record(EVENT)).resolves.toBe('duplicate');
      expect(settlement.settle).not.toHaveBeenCalled();
    });

    it('a rating error propagates (the transaction rolls the event back)', async () => {
      settlement.settle.mockRejectedValue(new Error('bad tiers'));
      await expect(recorder.record(EVENT)).rejects.toThrow('bad tiers');
    });

    it('existing row with the same hash → duplicate, no conflict row', async () => {
      repo.insertIfAbsent.mockResolvedValue(null);
      repo.findPayloadHash.mockResolvedValue({
        tenantId: EVENT.tenantId,
        payloadHash: HASH,
      });
      await expect(recorder.record(EVENT)).resolves.toBe('duplicate');
      expect(repo.insertConflict).not.toHaveBeenCalled();
    });

    it('existing row with a different hash → conflict row + warning', async () => {
      repo.insertIfAbsent.mockResolvedValue(null);
      repo.findPayloadHash.mockResolvedValue({
        tenantId: EVENT.tenantId,
        payloadHash: 'f'.repeat(64),
      });
      await expect(recorder.record(EVENT)).resolves.toBe('conflict');
      expect(repo.insertConflict).toHaveBeenCalledWith(
        EVENT,
        'f'.repeat(64),
        HASH,
      );
      expect(warn).toHaveBeenCalledWith(
        'Usage event id reused with a different payload',
        expect.objectContaining({ usageEventId: EVENT.id }),
      );
    });

    it('same hash under another tenant is still a conflict', async () => {
      repo.insertIfAbsent.mockResolvedValue(null);
      repo.findPayloadHash.mockResolvedValue({
        tenantId: '99999999-9999-4999-8999-999999999999',
        payloadHash: HASH,
      });
      await expect(recorder.record(EVENT)).resolves.toBe('conflict');
    });

    it('conflicted insert but no row found → throws (retryable)', async () => {
      repo.insertIfAbsent.mockResolvedValue(null);
      repo.findPayloadHash.mockResolvedValue(null);
      await expect(recorder.record(EVENT)).rejects.toThrow(/not found/);
    });

    it('a DB error propagates (the settle job retries on it)', async () => {
      repo.insertIfAbsent.mockRejectedValue(new Error('db down'));
      await expect(recorder.record(EVENT)).rejects.toThrow('db down');
    });
  });

  describe('recordOrRetry()', () => {
    it('returns the record() result when the DB is fine', async () => {
      await expect(recorder.recordOrRetry(EVENT)).resolves.toBe('inserted');
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('DB error → billing-settle job keyed by the event id, 10 attempts, exponential from 1s', async () => {
      repo.insertIfAbsent.mockRejectedValue(new Error('db down'));
      await expect(recorder.recordOrRetry(EVENT)).resolves.toBe('enqueued');
      expect(queue.add).toHaveBeenCalledWith(
        RECORD_USAGE_EVENT_JOB,
        EVENT,
        expect.objectContaining({
          jobId: EVENT.id,
          attempts: 10,
          backoff: { type: 'exponential', delay: 1000 },
        }),
      );
      expect(error).not.toHaveBeenCalled();
    });

    it('DB error + enqueue failure → one structured error line with the event, never throws', async () => {
      repo.insertIfAbsent.mockRejectedValue(new Error('db down'));
      queue.add.mockRejectedValue(new Error('redis down'));
      await expect(recorder.recordOrRetry(EVENT)).resolves.toBe('lost');
      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith(
        'usage_event_lost',
        expect.objectContaining({
          usageEventId: EVENT.id,
          recordError: 'db down',
          enqueueError: 'redis down',
          usageEvent: EVENT,
        }),
      );
    });

    it('a hanging enqueue times out and is logged as lost', async () => {
      jest.useFakeTimers();
      try {
        repo.insertIfAbsent.mockRejectedValue(new Error('db down'));
        queue.add.mockReturnValue(new Promise(() => undefined));
        const result = recorder.recordOrRetry(EVENT);
        await jest.advanceTimersByTimeAsync(SETTLE_ENQUEUE_TIMEOUT_MS);
        await expect(result).resolves.toBe('lost');
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('recordAfterResponse()', () => {
    function fakeRes(): Response & EventEmitter {
      return Object.assign(new EventEmitter(), {
        writableFinished: false,
        destroyed: false,
      }) as unknown as Response & EventEmitter;
    }

    it('does nothing until the response finishes, then records once', async () => {
      const res = fakeRes();
      recorder.recordAfterResponse(res, EVENT);
      await new Promise(setImmediate);
      expect(repo.insertIfAbsent).not.toHaveBeenCalled();

      res.emit('finish');
      res.emit('close');
      await new Promise(setImmediate);
      expect(repo.insertIfAbsent).toHaveBeenCalledTimes(1);
    });

    it('records on close when the client went away', async () => {
      const res = fakeRes();
      recorder.recordAfterResponse(res, EVENT);
      res.emit('close');
      await new Promise(setImmediate);
      expect(repo.insertIfAbsent).toHaveBeenCalledTimes(1);
    });

    it('records on the next tick when the response is already over', async () => {
      const res = Object.assign(fakeRes(), { destroyed: true });
      recorder.recordAfterResponse(res, EVENT);
      expect(repo.insertIfAbsent).not.toHaveBeenCalled(); // never synchronous
      await new Promise(setImmediate);
      expect(repo.insertIfAbsent).toHaveBeenCalledTimes(1);
    });

    it('never throws or rejects into the request path', async () => {
      repo.insertIfAbsent.mockRejectedValue(new Error('db down'));
      queue.add.mockRejectedValue(new Error('redis down'));
      const res = fakeRes();
      expect(() => recorder.recordAfterResponse(res, EVENT)).not.toThrow();
      res.emit('finish');
      await new Promise(setImmediate);
      await new Promise(setImmediate);
      expect(error).toHaveBeenCalledWith('usage_event_lost', expect.anything());
    });
  });
});
