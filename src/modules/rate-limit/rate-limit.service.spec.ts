import IORedisMock from 'ioredis-mock';
import { Redis } from 'ioredis';
import { RateLimitService } from './rate-limit.service';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TENANT = 'tenant-abc';
const PROVIDER = 'openai';
const RPM_LIMIT = 60;

function makeService(redis: Redis): RateLimitService {
  const svc = new RateLimitService(redis);
  svc.onModuleInit(); // load Lua script from disk
  return svc;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RateLimitService', () => {
  let redis: Redis;
  let service: RateLimitService;

  beforeEach(async () => {
    redis = new IORedisMock() as unknown as Redis;
    await redis.flushall();
    service = makeService(redis);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // 1. 60 sequential requests — all allowed
  // -------------------------------------------------------------------------

  it('allows the first 60 requests within a window', async () => {
    for (let i = 0; i < RPM_LIMIT; i++) {
      const result = await service.checkRpm(TENANT, PROVIDER, RPM_LIMIT);
      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(RPM_LIMIT - i - 1);
      expect(result.limitType).toBe('rpm');
      expect(result.retryAfterMs).toBeUndefined();
    }
  });

  // -------------------------------------------------------------------------
  // 2. 61st request — rejected
  // -------------------------------------------------------------------------

  it('rejects the 61st request and returns remaining 0', async () => {
    for (let i = 0; i < RPM_LIMIT; i++) {
      await service.checkRpm(TENANT, PROVIDER, RPM_LIMIT);
    }

    const result = await service.checkRpm(TENANT, PROVIDER, RPM_LIMIT);
    expect(result.allowed).toBe(false);
    expect(result.remaining).toBe(0);
    expect(result.retryAfterMs).toBe(60_000);
    expect(result.limitType).toBe('rpm');
  });

  // -------------------------------------------------------------------------
  // 3. After window expires — allowed again
  // -------------------------------------------------------------------------

  it('allows requests again after the window has elapsed', async () => {
    // Fill the window.
    for (let i = 0; i < RPM_LIMIT; i++) {
      await service.checkRpm(TENANT, PROVIDER, RPM_LIMIT);
    }
    expect((await service.checkRpm(TENANT, PROVIDER, RPM_LIMIT)).allowed).toBe(
      false,
    );

    // Advance Date.now() by 61 seconds so all entries fall outside the window.
    const future = Date.now() + 61_000;
    jest.spyOn(Date, 'now').mockReturnValue(future);

    const result = await service.checkRpm(TENANT, PROVIDER, RPM_LIMIT);
    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(RPM_LIMIT - 1);
  });

  // -------------------------------------------------------------------------
  // 4. Concurrency with limit = 1 — only one call passes
  // -------------------------------------------------------------------------

  it('allows only one of two concurrent calls when limit is 1', async () => {
    const [first, second] = await Promise.all([
      service.checkRpm(TENANT, PROVIDER, 1),
      service.checkRpm(TENANT, PROVIDER, 1),
    ]);

    const allowedCount = [first, second].filter((r) => r.allowed).length;
    expect(allowedCount).toBe(1);

    const rejectedCount = [first, second].filter((r) => !r.allowed).length;
    expect(rejectedCount).toBe(1);
  });

  // -------------------------------------------------------------------------
  // 5. getRemainingRpm reflects current state correctly
  // -------------------------------------------------------------------------

  it('getRemainingRpm returns the correct remaining count', async () => {
    const initialRemaining = await service.getRemainingRpm(
      TENANT,
      PROVIDER,
      RPM_LIMIT,
    );
    expect(initialRemaining).toBe(RPM_LIMIT);

    await service.checkRpm(TENANT, PROVIDER, RPM_LIMIT);
    await service.checkRpm(TENANT, PROVIDER, RPM_LIMIT);
    await service.checkRpm(TENANT, PROVIDER, RPM_LIMIT);

    const remaining = await service.getRemainingRpm(
      TENANT,
      PROVIDER,
      RPM_LIMIT,
    );
    expect(remaining).toBe(RPM_LIMIT - 3);
  });

  it('getRemainingRpm returns 0 when limit is exhausted', async () => {
    for (let i = 0; i < RPM_LIMIT; i++) {
      await service.checkRpm(TENANT, PROVIDER, RPM_LIMIT);
    }
    const remaining = await service.getRemainingRpm(
      TENANT,
      PROVIDER,
      RPM_LIMIT,
    );
    expect(remaining).toBe(0);
  });

  // -------------------------------------------------------------------------
  // 6. resetAt is approximately now + 60 seconds
  // -------------------------------------------------------------------------

  it('resetAt is ~60s in the future', async () => {
    const before = Date.now();
    const result = await service.checkRpm(TENANT, PROVIDER, RPM_LIMIT);
    const after = Date.now();

    expect(result.resetAt.getTime()).toBeGreaterThanOrEqual(before + 60_000);
    expect(result.resetAt.getTime()).toBeLessThanOrEqual(after + 60_000);
  });

  // -------------------------------------------------------------------------
  // 7. TPM check uses a separate key from RPM
  // -------------------------------------------------------------------------

  it('checkTpm uses a separate Redis key from checkRpm', async () => {
    // Fill up the RPM bucket
    for (let i = 0; i < RPM_LIMIT; i++) {
      await service.checkRpm(TENANT, PROVIDER, RPM_LIMIT);
    }
    expect((await service.checkRpm(TENANT, PROVIDER, RPM_LIMIT)).allowed).toBe(
      false,
    );

    // TPM bucket should still be clean
    const tpm = await service.checkTpm(TENANT, PROVIDER, 500, RPM_LIMIT);
    expect(tpm.allowed).toBe(true);
    expect(tpm.limitType).toBe('tpm');
  });

  // -------------------------------------------------------------------------
  // 8. Redis key format
  // -------------------------------------------------------------------------

  it('uses the correct Redis key format for RPM', async () => {
    const evalSpy = jest.spyOn(redis, 'eval');
    await service.checkRpm('t1', 'anthropic', 100);

    expect(evalSpy).toHaveBeenCalledWith(
      expect.any(String), // Lua script
      1,
      'ratelimit:t1:anthropic:rpm',
      expect.any(String), // now
      '60000',
      '100',
      expect.any(String), // member
    );
  });
  describe('hitSlidingWindow (MCP per-key limit)', () => {
    const KEY = 'tenant:tenant-abc:mcp:rl:key-1';

    it('allows `limit` hits, then rejects without adding more', async () => {
      for (let i = 0; i < 3; i++) {
        const r = await service.hitSlidingWindow(KEY, 60_000, 3);
        expect(r).toEqual({ allowed: true, remaining: 3 - i - 1 });
      }
      const over = await service.hitSlidingWindow(KEY, 60_000, 3);
      expect(over.allowed).toBe(false);
      expect(await redis.zcard(KEY)).toBe(3);
    });

    it('a cost of n takes n slots, all or nothing', async () => {
      expect(await service.hitSlidingWindow(KEY, 60_000, 10, 4)).toEqual({
        allowed: true,
        remaining: 6,
      });
      expect(await redis.zcard(KEY)).toBe(4);
      // 7 > the 6 left: rejected, and nothing is added.
      expect((await service.hitSlidingWindow(KEY, 60_000, 10, 7)).allowed).toBe(
        false,
      );
      expect(await redis.zcard(KEY)).toBe(4);
      // Exactly the 6 left: allowed, the window is now full.
      expect(await service.hitSlidingWindow(KEY, 60_000, 10, 6)).toEqual({
        allowed: true,
        remaining: 0,
      });
      expect(await redis.zcard(KEY)).toBe(10);
      expect((await service.hitSlidingWindow(KEY, 60_000, 10)).allowed).toBe(
        false,
      );
    });

    it('rejects a cost that is not a positive integer', async () => {
      await expect(
        service.hitSlidingWindow(KEY, 60_000, 10, 0),
      ).rejects.toThrow(RangeError);
      await expect(
        service.hitSlidingWindow(KEY, 60_000, 10, 1.5),
      ).rejects.toThrow(RangeError);
    });

    it('keys are independent', async () => {
      await service.hitSlidingWindow(KEY, 60_000, 1);
      const other = await service.hitSlidingWindow(`${KEY}-other`, 60_000, 1);
      expect(other.allowed).toBe(true);
    });

    it('old hits slide out of the window', async () => {
      const now = Date.now();
      const spy = jest.spyOn(Date, 'now').mockReturnValue(now);
      await service.hitSlidingWindow(KEY, 60_000, 1);
      expect((await service.hitSlidingWindow(KEY, 60_000, 1)).allowed).toBe(
        false,
      );
      spy.mockReturnValue(now + 60_001);
      expect((await service.hitSlidingWindow(KEY, 60_000, 1)).allowed).toBe(
        true,
      );
    });
  });
});
