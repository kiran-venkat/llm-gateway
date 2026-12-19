import { Job } from 'bull';
import { Redis } from 'ioredis';
import { UsageJob, UsageJobData } from './usage.job';
import { UsageRepository } from '../usage.repository';
import { CostCalculatorService } from '../cost-calculator.service';
import { BudgetCheckerService, BudgetStatus } from '../budget-checker.service';
import { PrismaService } from '../../../prisma/prisma.service';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeJobData(overrides: Partial<UsageJobData> = {}): UsageJobData {
  return {
    usageEventId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    clientRequestId: 'client-req-1',
    tenantId: 'tenant-11111111-2222-3333-4444-555555555555',
    apiKeyId: 'key-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    provider: 'anthropic',
    model: 'claude-haiku-4-5-20251001',
    requestedModel: 'claude-haiku-4-5-20251001',
    status: 'success',
    cacheHit: false,
    promptTokens: 16,
    completionTokens: 6,
    costUsd: 0.0000368,
    latencyMs: 420,
    stream: false,
    createdAt: '2026-03-15T10:00:00.000Z',
    sessionId: 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    ...overrides,
  };
}

function makeJob(data: UsageJobData): Job<UsageJobData> {
  return { data } as Job<UsageJobData>;
}

function makeUsageRepo(): jest.Mocked<UsageRepository> {
  return {
    recordRequest: jest.fn().mockResolvedValue(true),
  } as unknown as jest.Mocked<UsageRepository>;
}

function makeCostCalculator(
  cost = 0.0000368,
): jest.Mocked<CostCalculatorService> {
  return {
    calculateCost: jest.fn().mockResolvedValue(cost),
  } as unknown as jest.Mocked<CostCalculatorService>;
}

function makeBudgetChecker(
  status: BudgetStatus['status'] = 'ok',
  pct = 10,
): jest.Mocked<BudgetCheckerService> {
  const result: BudgetStatus =
    status === 'ok' && pct === 10
      ? { status: 'ok', pct: 10, monthlySpend: 1, monthlyBudget: 10 }
      : status === 'warning'
        ? { status: 'warning', pct, monthlySpend: pct, monthlyBudget: 100 }
        : { status: 'exceeded', pct, monthlySpend: pct, monthlyBudget: 100 };
  return {
    checkBudget: jest.fn().mockResolvedValue(result),
  } as unknown as jest.Mocked<BudgetCheckerService>;
}

function makeRedis(): jest.Mocked<
  Pick<Redis, 'get' | 'set' | 'zadd' | 'expire'>
> {
  return {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
    zadd: jest.fn().mockResolvedValue(1),
    expire: jest.fn().mockResolvedValue(1),
  } as unknown as jest.Mocked<Pick<Redis, 'get' | 'set' | 'zadd' | 'expire'>>;
}

// ---------------------------------------------------------------------------
// UsageJob processor tests
// ---------------------------------------------------------------------------

describe('UsageJob', () => {
  let usageRepo: jest.Mocked<UsageRepository>;
  let costCalculator: jest.Mocked<CostCalculatorService>;
  let budgetChecker: jest.Mocked<BudgetCheckerService>;
  let mockRedis: jest.Mocked<Pick<Redis, 'get' | 'set' | 'zadd' | 'expire'>>;
  let job: UsageJob;

  beforeEach(() => {
    usageRepo = makeUsageRepo();
    costCalculator = makeCostCalculator();
    budgetChecker = makeBudgetChecker();
    mockRedis = makeRedis();
    job = new UsageJob(
      usageRepo,
      costCalculator,
      budgetChecker,
      mockRedis as unknown as Redis,
    );
  });

  it('records the request with the job data (one repository call)', async () => {
    const data = makeJobData();
    await job.process(makeJob(data));

    expect(usageRepo.recordRequest).toHaveBeenCalledTimes(1);
    expect(usageRepo.recordRequest).toHaveBeenCalledWith(
      expect.objectContaining<Partial<UsageJobData>>({
        usageEventId: data.usageEventId,
        tenantId: data.tenantId,
        provider: data.provider,
        model: data.model,
        promptTokens: data.promptTokens,
        completionTokens: data.completionTokens,
        sessionId: data.sessionId,
      }),
    );
  });

  it('records the request before the budget check', async () => {
    const callOrder: string[] = [];
    usageRepo.recordRequest.mockImplementation(async () => {
      callOrder.push('recordRequest');
      return true;
    });
    budgetChecker.checkBudget.mockImplementation(async () => {
      callOrder.push('checkBudget');
      return { status: 'ok', pct: 10, monthlySpend: 1, monthlyBudget: 10 };
    });

    await job.process(makeJob(makeJobData()));

    expect(callOrder).toEqual(['recordRequest', 'checkBudget']);
  });

  it('calculates cost when costUsd is 0 and status is success', async () => {
    const data = makeJobData({ costUsd: 0, status: 'success' });
    costCalculator.calculateCost.mockResolvedValue(0.0000368);

    await job.process(makeJob(data));

    expect(costCalculator.calculateCost).toHaveBeenCalledWith(
      data.provider,
      data.model,
      data.promptTokens,
      data.completionTokens,
    );
    // The recalculated cost is passed to the repo
    expect(usageRepo.recordRequest).toHaveBeenCalledWith(
      expect.objectContaining({ costUsd: 0.0000368 }),
    );
  });

  it('records costUsd 0 for a pre-output error but keeps its tokens', async () => {
    const data = makeJobData({
      costUsd: 0,
      status: 'error',
      stream: true,
      promptTokens: 12,
      completionTokens: 0,
    });

    await job.process(makeJob(data));

    expect(costCalculator.calculateCost).not.toHaveBeenCalled();
    expect(usageRepo.recordRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        costUsd: 0,
        promptTokens: 12,
        completionTokens: 0,
      }),
    );
  });

  it('forces costUsd to 0 for a pre-output error even if a cost was passed', async () => {
    const data = makeJobData({ costUsd: 0.004, status: 'error' });

    await job.process(makeJob(data));

    expect(usageRepo.recordRequest).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', costUsd: 0 }),
    );
    expect(budgetChecker.checkBudget).toHaveBeenCalledWith(data.tenantId, 0);
  });

  it.each(['error_midstream', 'client_disconnected'] as const)(
    'calculates cost for status %s when tokens were used',
    async (status) => {
      const data = makeJobData({ costUsd: 0, status, stream: true });
      costCalculator.calculateCost.mockResolvedValue(0.00002);

      await job.process(makeJob(data));

      expect(costCalculator.calculateCost).toHaveBeenCalledTimes(1);
      expect(usageRepo.recordRequest).toHaveBeenCalledWith(
        expect.objectContaining({ status, costUsd: 0.00002 }),
      );
    },
  );

  it('does NOT recalculate cost when costUsd is already set', async () => {
    const data = makeJobData({ costUsd: 0.005 });
    await job.process(makeJob(data));

    expect(costCalculator.calculateCost).not.toHaveBeenCalled();
    expect(usageRepo.recordRequest).toHaveBeenCalledWith(
      expect.objectContaining({ costUsd: 0.005 }),
    );
  });

  it('does NOT calculate cost for a cached request', async () => {
    const data = makeJobData({ costUsd: 0, status: 'cached', cacheHit: true });
    await job.process(makeJob(data));

    expect(costCalculator.calculateCost).not.toHaveBeenCalled();
  });

  it('does NOT calculate cost when no tokens were used', async () => {
    const data = makeJobData({
      costUsd: 0,
      status: 'error',
      promptTokens: 0,
      completionTokens: 0,
    });
    await job.process(makeJob(data));

    expect(costCalculator.calculateCost).not.toHaveBeenCalled();
  });

  it('rejects when the repository throws — lets Bull retry — and skips later steps', async () => {
    usageRepo.recordRequest.mockRejectedValue(new Error('DB connection lost'));

    await expect(job.process(makeJob(makeJobData()))).rejects.toThrow(
      'DB connection lost',
    );
    expect(mockRedis.zadd).not.toHaveBeenCalled();
    expect(budgetChecker.checkBudget).not.toHaveBeenCalled();
  });

  it('a replay (row already recorded) still completes the idempotent steps', async () => {
    usageRepo.recordRequest.mockResolvedValue(false);
    const data = makeJobData();

    await expect(job.process(makeJob(data))).resolves.toBeUndefined();

    // ZADD is keyed by usageEventId, so repeating it is harmless.
    expect(mockRedis.zadd).toHaveBeenCalledWith(
      expect.any(String),
      data.latencyMs,
      data.usageEventId,
    );
    expect(budgetChecker.checkBudget).toHaveBeenCalledTimes(1);
  });

  it('does not set Redis key when budget status is warning (80%+)', async () => {
    budgetChecker = makeBudgetChecker('warning', 85);
    job = new UsageJob(
      usageRepo,
      costCalculator,
      budgetChecker,
      mockRedis as unknown as Redis,
    );

    await job.process(makeJob(makeJobData()));

    // Budget warn logging is now owned by BudgetCheckerService, not UsageJob.
    // UsageJob only sets the Redis block key on exceeded — not on warning.
    expect(mockRedis.set).not.toHaveBeenCalled();
  });

  it('ZADDs latency sample to Redis sorted set after recording usage', async () => {
    const data = makeJobData({
      latencyMs: 420,
      tenantId: 'tenant-11111111-2222-3333-4444-555555555555',
      provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
      createdAt: '2026-03-15T10:00:00.000Z',
    });
    await job.process(makeJob(data));

    const expectedKey = `tenant:${data.tenantId}:latency:${data.provider}:${data.model}:2026-03-15`;
    expect(mockRedis.zadd).toHaveBeenCalledWith(
      expectedKey,
      420,
      data.usageEventId,
    );
    expect(mockRedis.expire).toHaveBeenCalledWith(expectedKey, 48 * 60 * 60);
  });

  it('sets Redis budget:exceeded key when budget is exceeded', async () => {
    budgetChecker = makeBudgetChecker('exceeded', 105);
    job = new UsageJob(
      usageRepo,
      costCalculator,
      budgetChecker,
      mockRedis as unknown as Redis,
    );

    const data = makeJobData();
    await job.process(makeJob(data));

    // Budget error logging is now owned by BudgetCheckerService.
    // UsageJob is responsible for setting the Redis block key.
    expect(mockRedis.set).toHaveBeenCalledWith(
      `tenant:${data.tenantId}:budget:exceeded`,
      '1',
      'EX',
      expect.any(Number),
    );
    // TTL must be positive (seconds until end of month)
    const ttl = (mockRedis.set as jest.Mock).mock.calls[0][3] as number;
    expect(ttl).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// UsageRepository unit tests
// ---------------------------------------------------------------------------

describe('UsageRepository', () => {
  interface MockTx {
    $executeRaw: jest.Mock;
    requestSpan: { create: jest.Mock };
  }

  function makePrisma(insertCount = 1): {
    prisma: jest.Mocked<PrismaService>;
    tx: MockTx;
  } {
    const tx: MockTx = {
      // First call is the requests INSERT; later calls the usage_daily upsert.
      $executeRaw: jest
        .fn()
        .mockResolvedValueOnce(insertCount)
        .mockResolvedValue(1),
      requestSpan: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      ...tx,
      $transaction: jest.fn(async (fn: (client: MockTx) => Promise<unknown>) =>
        fn(tx),
      ),
    } as unknown as jest.Mocked<PrismaService>;
    return { prisma, tx };
  }

  async function makeRepo(insertCount = 1) {
    const { UsageRepository: Repo } = await import('../usage.repository');
    const { prisma, tx } = makePrisma(insertCount);
    return { repo: new Repo(prisma), prisma, tx };
  }

  /** The Prisma.Sql object passed to $executeRaw for the requests INSERT. */
  function insertSql(tx: MockTx): { sql: string; values: unknown[] } {
    return tx.$executeRaw.mock.calls[0][0] as {
      sql: string;
      values: unknown[];
    };
  }

  /** Interpolated values of the tagged-template usage_daily upsert. */
  function upsertValues(mock: jest.Mock, call = 0): unknown[] {
    const [, ...values] = mock.mock.calls[call] as unknown[];
    return values;
  }

  it('recordRequest runs insert, span and daily upsert in one transaction', async () => {
    const { repo, prisma, tx } = await makeRepo(1);
    const data = makeJobData({ userLabel: 'opaque-label' });

    await expect(repo.recordRequest(data)).resolves.toBe(true);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    expect(tx.requestSpan.create).toHaveBeenCalledWith({
      data: {
        sessionId: data.sessionId,
        tenantId: data.tenantId,
        requestId: data.usageEventId,
        userLabel: 'opaque-label',
        parentRequestId: null,
      },
    });
  });

  it('recordRequest skips the span and the daily upsert when the insert conflicts', async () => {
    const { repo, tx } = await makeRepo(0);

    await expect(repo.recordRequest(makeJobData())).resolves.toBe(false);

    expect(tx.$executeRaw).toHaveBeenCalledTimes(1); // the INSERT only
    expect(tx.requestSpan.create).not.toHaveBeenCalled();
  });

  it('the requests INSERT uses ON CONFLICT (id) DO NOTHING with the server usageEventId', async () => {
    const { repo, tx } = await makeRepo(1);
    const data = makeJobData({
      usageEventId: 'req-fixed-id-1234',
      clientRequestId: 'not-a-uuid',
      promptTokens: 16,
      completionTokens: 6,
    });

    await repo.insertRequestIfAbsent(data, tx as never);

    const { sql, values } = insertSql(tx);
    expect(sql).toMatch(/INSERT INTO requests/);
    expect(sql).toMatch(/ON CONFLICT \("id"\) DO NOTHING/);
    expect(values[0]).toBe('req-fixed-id-1234');
    expect(sql).toMatch(/"clientRequestId"/);
    expect(values[values.length - 1]).toBe('not-a-uuid');
    expect(values).toEqual(expect.arrayContaining([16, 6, 22]));
  });

  it('upsertDailyUsage calls $executeRaw exactly once', async () => {
    const { repo, prisma } = await makeRepo();

    await repo.upsertDailyUsage(makeJobData());

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('upsertDailyUsage passes correct increment values to $executeRaw', async () => {
    const { repo, prisma } = await makeRepo();
    const data = makeJobData({
      promptTokens: 16,
      completionTokens: 6,
      costUsd: 0.0000368,
      latencyMs: 420,
      status: 'success',
      cacheHit: false,
    });

    await repo.upsertDailyUsage(data);

    const values = upsertValues(prisma.$executeRaw as unknown as jest.Mock);
    expect(values).toContain(data.tenantId);
    expect(values).toContain(data.provider);
    expect(values).toContain(data.model);
    // totalTokens = 16 + 6 = 22
    expect(values).toContain(22);
    // isSuccess = 1 for 'success'
    expect(values).toContain(1);
    // isCached = 0 for cacheHit:false
    expect(values).toContain(0);
  });

  // Values 5-7 of the upsert are isSuccess, isCached, isError (VALUES order).
  it.each([
    ['success', [1, 0, 0]],
    ['error', [0, 0, 1]],
    ['error_midstream', [0, 0, 1]],
    ['client_disconnected', [0, 0, 0]],
  ] as const)(
    'upsertDailyUsage counts status %s as [success, cached, error] = %j',
    async (status, flags) => {
      const { repo, prisma } = await makeRepo();

      await repo.upsertDailyUsage(makeJobData({ status }));

      const values = upsertValues(prisma.$executeRaw as unknown as jest.Mock);
      expect(values.slice(5, 8)).toEqual(flags);
    },
  );
});
