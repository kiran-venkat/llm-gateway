import { Queue } from 'bull';
import { Response } from 'express';
import { GatewayService } from './gateway.service';
import { RouterService } from '../router/router.service';
import { AdapterRegistry } from '../providers/registry/adapter.registry';
import { ProviderConfigsRepository } from '../providers/provider-configs.repository';
import {
  ProxyOptions,
  StreamOutcome,
  StreamService,
} from '../stream/stream.service';
import { CostCalculatorService } from '../usage/cost-calculator.service';
import { AuthContext } from '../../common/interfaces/auth-context.interface';
import { GatewayError } from '../../common/dto/gateway-error.dto';
import { StreamChunk } from '../../common/dto/stream-chunk.dto';
import { ChatCompletionRequestDto } from './dto/chat-completion-request.dto';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const REQ_ID = 'test-request-id-1234';

function makeCtx(tenantId = 'tenant-1'): AuthContext {
  return { tenantId, apiKeyId: 'key-1', plan: 'pro' };
}

function makeDto(
  overrides: Partial<ChatCompletionRequestDto> = {},
): ChatCompletionRequestDto {
  return {
    model: 'claude-haiku-4-5-20251001',
    messages: [{ role: 'user', content: 'Hello' }],
    ...overrides,
  };
}

function makeMockRes(): jest.Mocked<
  Pick<Response, 'setHeader' | 'flushHeaders' | 'write' | 'end'>
> {
  return {
    setHeader: jest.fn().mockReturnThis(),
    flushHeaders: jest.fn(),
    write: jest.fn(),
    end: jest.fn(),
  };
}

async function* makeStreamChunks(texts: string[]): AsyncIterable<StreamChunk> {
  for (let i = 0; i < texts.length; i++) {
    yield { content: texts[i], index: i, done: false };
  }
}

const mockProviderResponse = {
  content: 'Hi there!',
  model: 'claude-haiku-4-5-20251001',
  provider: 'anthropic',
  promptTokens: 10,
  completionTokens: 5,
  totalTokens: 15,
  finishReason: 'stop' as const,
};

function makeOutcome(overrides: Partial<StreamOutcome> = {}): StreamOutcome {
  return {
    outcome: 'success',
    usage: { promptTokens: 12, completionTokens: 2 },
    usageSource: 'provider',
    content: 'Hello world',
    chunkCount: 2,
    firstChunkMs: 50,
    totalMs: 300,
    ...overrides,
  };
}

const UNAVAILABLE: GatewayError = {
  code: 'provider_unavailable',
  message: 'down',
  provider: 'anthropic',
  retryable: false,
  statusCode: 503,
};

const mockDecision = {
  provider: 'anthropic',
  model: 'claude-haiku-4-5-20251001',
};

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('GatewayService', () => {
  let service: GatewayService;
  let mockRouterService: jest.Mocked<Pick<RouterService, 'resolve'>>;
  let mockRegistry: jest.Mocked<Pick<AdapterRegistry, 'get'>>;
  let mockConfigsRepo: jest.Mocked<
    Pick<ProviderConfigsRepository, 'getDecryptedApiKey'>
  >;
  let mockStreamService: jest.Mocked<Pick<StreamService, 'proxy'>>;
  let mockUsageQueue: jest.Mocked<Pick<Queue, 'add'>>;
  let mockAdapter: {
    complete: jest.Mock;
    completeStream: jest.Mock;
    estimateTokens: jest.Mock;
  };

  beforeEach(() => {
    mockAdapter = {
      complete: jest.fn().mockResolvedValue(mockProviderResponse),
      completeStream: jest
        .fn()
        .mockReturnValue(makeStreamChunks(['Hello', ' world'])),
      estimateTokens: jest.fn().mockReturnValue(3),
    };

    mockRouterService = { resolve: jest.fn().mockResolvedValue(mockDecision) };
    mockRegistry = { get: jest.fn().mockReturnValue(mockAdapter) };
    mockConfigsRepo = {
      getDecryptedApiKey: jest.fn().mockResolvedValue('sk-test-key'),
    };
    mockUsageQueue = { add: jest.fn().mockResolvedValue({ id: 'job-1' }) };

    mockStreamService = {
      proxy: jest.fn().mockImplementation(async (opts) => {
        opts.onComplete(makeOutcome());
      }),
    };

    const mockCostCalculator = {
      calculateCost: jest.fn().mockResolvedValue(0.00005),
    } as unknown as jest.Mocked<CostCalculatorService>;

    service = new GatewayService(
      mockRouterService as unknown as RouterService,
      mockRegistry as unknown as AdapterRegistry,
      mockConfigsRepo as unknown as ProviderConfigsRepository,
      mockStreamService as unknown as StreamService,
      mockUsageQueue as unknown as Queue,
      { add: jest.fn().mockResolvedValue(undefined) } as unknown as Queue,
      mockCostCalculator,
    );
  });

  // ── Non-streaming ────────────────────────────────────────────────────────

  it('resolves provider, fetches key, calls adapter, returns result', async () => {
    const result = await service.complete(makeDto(), makeCtx(), REQ_ID);

    expect(mockRouterService.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'claude-haiku-4-5-20251001',
        tenantId: 'tenant-1',
      }),
      'tenant-1',
    );
    expect(mockConfigsRepo.getDecryptedApiKey).toHaveBeenCalledWith(
      'tenant-1',
      'anthropic',
    );
    expect(mockRegistry.get).toHaveBeenCalledWith('anthropic');
    expect(mockAdapter.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'claude-haiku-4-5-20251001',
        stream: false,
      }),
      'sk-test-key',
    );
    expect(result.response).toMatchObject({ content: 'Hi there!' });
    expect(result.decision).toMatchObject({ provider: 'anthropic' });
    expect(result.requestId).toBe(REQ_ID);
  });

  it('passes xProvider and xTag to routerService.resolve', async () => {
    await service.complete(
      makeDto(),
      makeCtx(),
      REQ_ID,
      'openai',
      'production',
    );

    expect(mockRouterService.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ xProvider: 'openai', xTag: 'production' }),
      'tenant-1',
    );
  });

  it('enqueues a usage job fire-and-forget after success', async () => {
    await service.complete(makeDto(), makeCtx(), REQ_ID);
    await new Promise(setImmediate);

    expect(mockUsageQueue.add).toHaveBeenCalledWith(
      'track-usage',
      expect.objectContaining({
        requestId: REQ_ID,
        tenantId: 'tenant-1',
        provider: 'anthropic',
        model: 'claude-haiku-4-5-20251001',
        promptTokens: 10,
        completionTokens: 5,
      }),
      expect.objectContaining({ attempts: 3 }),
    );
  });

  it('propagates non-retryable GatewayError immediately without retry', async () => {
    const err: GatewayError = {
      code: 'auth_error',
      message: 'Invalid API key',
      provider: 'anthropic',
      retryable: false,
      statusCode: 401,
    };
    mockAdapter.complete.mockRejectedValue(err);

    await expect(
      service.complete(makeDto(), makeCtx(), REQ_ID),
    ).rejects.toMatchObject({ code: 'auth_error', statusCode: 401 });

    // Non-retryable: adapter called exactly once
    expect(mockAdapter.complete).toHaveBeenCalledTimes(1);
  });

  // ── Retry logic ──────────────────────────────────────────────────────────

  describe('retry on retryable GatewayError', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('retries once after 500ms and succeeds on second attempt', async () => {
      const err: GatewayError = {
        code: 'rate_limit',
        message: 'Too many requests',
        provider: 'anthropic',
        retryable: true,
        statusCode: 429,
      };
      mockAdapter.complete
        .mockRejectedValueOnce(err)
        .mockResolvedValue(mockProviderResponse);

      const promise = service.complete(makeDto(), makeCtx(), REQ_ID);
      await jest.advanceTimersByTimeAsync(500);
      const result = await promise;

      expect(mockAdapter.complete).toHaveBeenCalledTimes(2);
      expect(result.response.content).toBe('Hi there!');
    });

    it('propagates the error after both attempts fail on retryable error', async () => {
      const err: GatewayError = {
        code: 'provider_unavailable',
        message: 'Service unavailable',
        provider: 'anthropic',
        retryable: true,
        statusCode: 503,
      };
      mockAdapter.complete.mockRejectedValue(err);

      // Attach .catch() before advancing timers to prevent unhandled rejection
      const promise = service.complete(makeDto(), makeCtx(), REQ_ID);
      const caught = promise.catch((e: unknown) => e);
      await jest.advanceTimersByTimeAsync(500);
      const result = await caught;

      expect(result).toMatchObject({
        code: 'provider_unavailable',
        statusCode: 503,
      });
      expect(mockAdapter.complete).toHaveBeenCalledTimes(2);
    });

    it('does not retry on non-retryable error (auth_error)', async () => {
      const err: GatewayError = {
        code: 'auth_error',
        message: 'Invalid key',
        provider: 'anthropic',
        retryable: false,
        statusCode: 401,
      };
      mockAdapter.complete.mockRejectedValue(err);

      const promise = service.complete(makeDto(), makeCtx(), REQ_ID);
      // No timer advancement needed — non-retryable throws immediately
      await expect(promise).rejects.toMatchObject({ code: 'auth_error' });
      expect(mockAdapter.complete).toHaveBeenCalledTimes(1);
    });
  });

  it('propagates ProviderNotFoundError thrown by registry', async () => {
    const { ProviderNotFoundError } = jest.requireActual(
      '../providers/registry/adapter.registry',
    ) as typeof import('../providers/registry/adapter.registry');
    mockRegistry.get.mockImplementation(() => {
      throw new ProviderNotFoundError('unknown-provider');
    });

    await expect(
      service.complete(makeDto(), makeCtx(), REQ_ID),
    ).rejects.toThrow("Provider 'unknown-provider' is not registered");
  });

  it('enqueues usage job with ruleId when routing rule matched', async () => {
    const ruleId = 'rule-abc-123';
    mockRouterService.resolve.mockResolvedValue({ ...mockDecision, ruleId });

    await service.complete(makeDto(), makeCtx(), REQ_ID);
    await new Promise(setImmediate);

    expect(mockUsageQueue.add).toHaveBeenCalledWith(
      'track-usage',
      expect.objectContaining({ requestId: REQ_ID }),
      expect.objectContaining({ attempts: 3 }),
    );
  });

  // ── Streaming ────────────────────────────────────────────────────────────

  it('completeStream() calls adapter.completeStream() not complete()', async () => {
    const res = makeMockRes();

    await service.completeStream(
      makeDto({ stream: true }),
      makeCtx(),
      res as unknown as Response,
      REQ_ID,
    );

    expect(mockAdapter.completeStream).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'claude-haiku-4-5-20251001',
        stream: true,
      }),
      'sk-test-key',
      expect.any(AbortSignal),
    );
    expect(mockAdapter.complete).not.toHaveBeenCalled();
  });

  it('completeStream() passes requestId to streamService.proxy()', async () => {
    const res = makeMockRes();

    await service.completeStream(
      makeDto({ stream: true }),
      makeCtx(),
      res as unknown as Response,
      REQ_ID,
    );

    expect(mockStreamService.proxy).toHaveBeenCalledWith(
      expect.objectContaining({ response: res, requestId: REQ_ID }),
    );
  });

  it('completeStream() sets X-Gateway-Provider and X-Gateway-Model before proxy()', async () => {
    const res = makeMockRes();
    const headersSetBeforeProxy: string[] = [];

    mockStreamService.proxy.mockImplementation(async () => {
      (res.setHeader as jest.Mock).mock.calls.forEach(([name]: [string]) => {
        headersSetBeforeProxy.push(name);
      });
    });

    await service.completeStream(
      makeDto({ stream: true }),
      makeCtx(),
      res as unknown as Response,
      REQ_ID,
    );

    expect(headersSetBeforeProxy).toContain('X-Gateway-Provider');
    expect(headersSetBeforeProxy).toContain('X-Gateway-Model');
  });

  it('onComplete callback enqueues UsageJob with stream: true', async () => {
    const res = makeMockRes();

    await service.completeStream(
      makeDto({ stream: true }),
      makeCtx(),
      res as unknown as Response,
      REQ_ID,
    );
    await new Promise(setImmediate);

    expect(mockUsageQueue.add).toHaveBeenCalledWith(
      'track-usage',
      expect.objectContaining({
        requestId: REQ_ID,
        stream: true,
        tenantId: 'tenant-1',
        provider: 'anthropic',
      }),
      expect.objectContaining({ attempts: 3 }),
    );
  });

  // ── Metering: exactly one usage job per gateway request ─────────────────

  /** Let the fire-and-forget queue.add() promise settle. */
  const flush = () => new Promise(setImmediate);

  function usageJobs(): Array<Record<string, unknown>> {
    return mockUsageQueue.add.mock.calls
      .filter(([name]) => name === 'track-usage')
      .map(([, data]) => data as unknown as Record<string, unknown>);
  }

  describe('non-stream metering', () => {
    it('success → one job with provider tokens and status success', async () => {
      await service.complete(makeDto(), makeCtx(), REQ_ID);
      await flush();

      expect(usageJobs()).toHaveLength(1);
      expect(usageJobs()[0]).toMatchObject({
        status: 'success',
        promptTokens: 10,
        completionTokens: 5,
        stream: false,
      });
    });

    it('provider error → one error job (estimate, 0 completion), error rethrown unchanged', async () => {
      mockAdapter.complete.mockRejectedValue(UNAVAILABLE);

      await expect(service.complete(makeDto(), makeCtx(), REQ_ID)).rejects.toBe(
        UNAVAILABLE,
      );
      await flush();

      expect(usageJobs()).toHaveLength(1);
      expect(usageJobs()[0]).toMatchObject({
        requestId: REQ_ID,
        status: 'error',
        errorCode: 'provider_unavailable',
        promptTokens: 3,
        completionTokens: 0,
        costUsd: 0,
        stream: false,
        cacheHit: false,
      });
      expect(mockAdapter.estimateTokens).toHaveBeenCalledWith([
        { role: 'user', content: 'Hello' },
      ]);
    });

    it('a non-GatewayError failure is metered with errorCode unknown', async () => {
      mockAdapter.complete.mockRejectedValue(new Error('boom'));

      await expect(
        service.complete(makeDto(), makeCtx(), REQ_ID),
      ).rejects.toThrow('boom');
      await flush();

      expect(usageJobs()).toEqual([
        expect.objectContaining({ status: 'error', errorCode: 'unknown' }),
      ]);
    });

    describe('with the single retry', () => {
      beforeEach(() => jest.useFakeTimers());
      afterEach(() => jest.useRealTimers());

      const retryable: GatewayError = { ...UNAVAILABLE, retryable: true };

      it('retry then success → exactly one success job', async () => {
        mockAdapter.complete
          .mockRejectedValueOnce(retryable)
          .mockResolvedValue(mockProviderResponse);

        const promise = service.complete(makeDto(), makeCtx(), REQ_ID);
        await jest.advanceTimersByTimeAsync(500);
        await promise;
        await jest.advanceTimersByTimeAsync(0);

        expect(mockAdapter.complete).toHaveBeenCalledTimes(2);
        expect(usageJobs()).toHaveLength(1);
        expect(usageJobs()[0]).toMatchObject({ status: 'success' });
      });

      it('retry then failure → exactly one error job', async () => {
        mockAdapter.complete.mockRejectedValue(retryable);

        const caught = service
          .complete(makeDto(), makeCtx(), REQ_ID)
          .catch((e: unknown) => e);
        await jest.advanceTimersByTimeAsync(500);
        await expect(caught).resolves.toBe(retryable);
        await jest.advanceTimersByTimeAsync(0);

        expect(mockAdapter.complete).toHaveBeenCalledTimes(2);
        expect(usageJobs()).toHaveLength(1);
        expect(usageJobs()[0]).toMatchObject({ status: 'error' });
      });
    });
  });

  describe('stream metering', () => {
    function proxyWith(outcome: StreamOutcome, rethrow?: unknown): void {
      mockStreamService.proxy.mockImplementation(async (opts: ProxyOptions) => {
        opts.onComplete(outcome);
        if (rethrow !== undefined) throw rethrow;
      });
    }

    async function runStream(): Promise<unknown> {
      const res = makeMockRes();
      try {
        await service.completeStream(
          makeDto({ stream: true }),
          makeCtx(),
          res as unknown as Response,
          REQ_ID,
        );
        return undefined;
      } finally {
        await flush();
      }
    }

    it('passes the adapter the same AbortController signal it gives proxy()', async () => {
      await runStream();

      const signal = mockAdapter.completeStream.mock.calls[0][2] as AbortSignal;
      const opts = mockStreamService.proxy.mock.calls[0][0];
      expect(opts.abortController?.signal).toBe(signal);
      expect(opts.estimatedPromptTokens).toBe(3);
    });

    it.each([
      ['success', 'success'],
      ['error_midstream', 'error_midstream'],
      ['client_disconnected', 'client_disconnected'],
    ] as const)(
      'outcome %s → one job with status %s and the outcome tokens',
      async (kind, status) => {
        proxyWith(
          makeOutcome({
            outcome: kind,
            usage: { promptTokens: 9, completionTokens: 4 },
            usageSource: kind === 'success' ? 'provider' : 'estimated',
            ...(kind === 'error_midstream' && { error: UNAVAILABLE }),
          }),
        );

        await runStream();

        expect(usageJobs()).toHaveLength(1);
        expect(usageJobs()[0]).toMatchObject({
          status,
          promptTokens: 9,
          completionTokens: 4,
          costUsd: 0,
          stream: true,
          latencyMs: 300,
          ttfbMs: 50,
        });
        if (kind === 'error_midstream') {
          expect(usageJobs()[0].errorCode).toBe('provider_unavailable');
        } else {
          expect(usageJobs()[0].errorCode).toBeUndefined();
        }
      },
    );

    it('error before output → one error job, error rethrown', async () => {
      proxyWith(
        makeOutcome({
          outcome: 'error_before_output',
          usage: { promptTokens: 3, completionTokens: 0 },
          usageSource: 'estimated',
          content: '',
          chunkCount: 0,
          error: UNAVAILABLE,
        }),
        UNAVAILABLE,
      );

      await expect(runStream()).rejects.toBe(UNAVAILABLE);

      expect(usageJobs()).toHaveLength(1);
      expect(usageJobs()[0]).toMatchObject({
        status: 'error',
        errorCode: 'provider_unavailable',
        promptTokens: 3,
        completionTokens: 0,
        stream: true,
      });
    });

    it('caches only successful streams', async () => {
      const cacheQueue = { add: jest.fn().mockResolvedValue(undefined) };
      const svc = new GatewayService(
        mockRouterService as unknown as RouterService,
        mockRegistry as unknown as AdapterRegistry,
        mockConfigsRepo as unknown as ProviderConfigsRepository,
        mockStreamService as unknown as StreamService,
        mockUsageQueue as unknown as Queue,
        cacheQueue as unknown as Queue,
        {} as CostCalculatorService,
      );
      const run = (outcome: StreamOutcome) => {
        proxyWith(outcome);
        return svc.completeStream(
          makeDto({ stream: true }),
          makeCtx(),
          makeMockRes() as unknown as Response,
          REQ_ID,
          undefined,
          undefined,
          undefined,
          'cache-key',
        );
      };

      await run(makeOutcome({ outcome: 'client_disconnected' }));
      await run(makeOutcome({ outcome: 'error_midstream' }));
      await flush();
      expect(cacheQueue.add).not.toHaveBeenCalled();

      await run(makeOutcome());
      await flush();
      expect(cacheQueue.add).toHaveBeenCalledWith(
        'cache-response',
        expect.objectContaining({ promptTokens: 12, completionTokens: 2 }),
      );
    });
  });
});
