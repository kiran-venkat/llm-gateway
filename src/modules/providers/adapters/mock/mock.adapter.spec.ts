import {
  abortableSleep,
  MockAdapter,
  MOCK_DEFAULT_COMPLETION_TOKENS,
  parseMockRequest,
} from './mock.adapter';
import { GatewayRequest } from '../../../../common/dto/gateway-request.dto';
import { StreamChunk } from '../../../../common/dto/stream-chunk.dto';
import { GatewayError } from '../../../../common/dto/gateway-error.dto';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeRequest(
  content: string,
  overrides: Partial<GatewayRequest> = {},
): GatewayRequest {
  return {
    model: 'mock-small',
    messages: [{ role: 'user', content }],
    tenantId: 'tenant-1',
    ...overrides,
  };
}

interface StreamRun {
  chunks: StreamChunk[];
  error?: unknown;
}

async function drain(iterable: AsyncIterable<StreamChunk>): Promise<StreamRun> {
  const chunks: StreamChunk[] = [];
  try {
    for await (const chunk of iterable) {
      chunks.push(chunk);
    }
    return { chunks };
  } catch (error: unknown) {
    return { chunks, error };
  }
}

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (err: unknown) {
    return err;
  }
  throw new Error('expected the call to throw');
}

const UNAVAILABLE: Partial<GatewayError> = {
  code: 'provider_unavailable',
  provider: 'mock',
  retryable: false,
  statusCode: 503,
};

describe('MockAdapter', () => {
  let adapter: MockAdapter;

  beforeEach(() => {
    adapter = new MockAdapter();
  });

  it('has name "mock"', () => {
    expect(adapter.name).toBe('mock');
  });

  // -------------------------------------------------------------------------
  // Directive parsing and token counting
  // -------------------------------------------------------------------------

  describe('parseMockRequest', () => {
    it('returns the default scenario when there are no directives', () => {
      const { scenario } = parseMockRequest([{ role: 'user', content: 'hi' }]);
      expect(scenario).toEqual({
        failBefore: false,
        noUsage: false,
        retryableOnce: false,
      });
    });

    it('parses several directives in one message', () => {
      const { scenario, messages } = parseMockRequest([
        {
          role: 'user',
          content:
            'hello [[mock:slow=10]] [[mock:no_usage]][[mock:fail_after=3]]',
        },
      ]);
      expect(scenario.slowMs).toBe(10);
      expect(scenario.noUsage).toBe(true);
      expect(scenario.failAfter).toBe(3);
      expect(messages[0].content).toBe('hello');
    });

    it('reads directives only from the LAST user message', () => {
      const { scenario } = parseMockRequest([
        { role: 'user', content: '[[mock:fail_before]] old turn' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'new turn' },
      ]);
      expect(scenario.failBefore).toBe(false);
    });

    it('strips directives from every message, including earlier ones', () => {
      const { messages } = parseMockRequest([
        { role: 'system', content: '[[mock:no_usage]]sys' },
        { role: 'user', content: 'a [[mock:fail_before]]' },
      ]);
      expect(messages.map((m) => m.content)).toEqual(['sys', 'a']);
    });

    it('ignores and strips unknown directive names', () => {
      const { scenario, messages } = parseMockRequest([
        { role: 'user', content: 'x [[mock:bogus=1]]' },
      ]);
      expect(scenario.failBefore).toBe(false);
      expect(messages[0].content).toBe('x');
    });

    it('does not mutate the input messages', () => {
      const input = [{ role: 'user' as const, content: 'a [[mock:no_usage]]' }];
      parseMockRequest(input);
      expect(input[0].content).toBe('a [[mock:no_usage]]');
    });
  });

  describe('estimateTokens', () => {
    it('is ceil(total chars / 4) across all messages', () => {
      expect(
        adapter.estimateTokens([
          { role: 'system', content: 'abcde' }, // 5
          { role: 'user', content: 'abcd' }, // 4
        ]),
      ).toBe(3); // ceil(9 / 4)
    });

    it('does not count directive text', () => {
      expect(
        adapter.estimateTokens([
          { role: 'user', content: 'abcd [[mock:slow=1000]]' },
        ]),
      ).toBe(1);
    });

    it('returns 0 for empty content', () => {
      expect(adapter.estimateTokens([{ role: 'user', content: '' }])).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // complete()
  // -------------------------------------------------------------------------

  describe('complete', () => {
    it('returns deterministic content and usage', async () => {
      const res = await adapter.complete(
        makeRequest('abcdefgh [[mock:slow=0]]', { maxTokens: 3 }),
        'ignored',
      );
      expect(res).toEqual({
        content: 'tok1 tok2 tok3',
        model: 'mock-small',
        provider: 'mock',
        promptTokens: 2, // 'abcdefgh' = 8 chars
        completionTokens: 3,
        totalTokens: 5,
        finishReason: 'length',
      });
    });

    it(`defaults to ${MOCK_DEFAULT_COMPLETION_TOKENS} completion tokens`, async () => {
      const res = await adapter.complete(makeRequest('hi'), 'k');
      expect(res.completionTokens).toBe(MOCK_DEFAULT_COMPLETION_TOKENS);
      expect(res.content.split(' ')).toHaveLength(
        MOCK_DEFAULT_COMPLETION_TOKENS,
      );
      expect(res.finishReason).toBe('stop');
    });

    it('echoes the requested model (mock-large)', async () => {
      const res = await adapter.complete(
        makeRequest('hi', { model: 'mock-large', maxTokens: 1 }),
        'k',
      );
      expect(res.model).toBe('mock-large');
    });

    it('fail_before throws a non-retryable 503 provider_unavailable', async () => {
      const err = await captureError(() =>
        adapter.complete(makeRequest('[[mock:fail_before]]'), 'k'),
      );
      expect(err).toMatchObject(UNAVAILABLE);
    });

    it('fail_after=N throws on the non-stream path', async () => {
      const err = await captureError(() =>
        adapter.complete(makeRequest('[[mock:fail_after=3]]'), 'k'),
      );
      expect(err).toMatchObject(UNAVAILABLE);
    });

    it('slow=MS waits before returning', async () => {
      jest.useFakeTimers();
      try {
        let settled = false;
        const p = adapter
          .complete(makeRequest('[[mock:slow=200]]', { maxTokens: 1 }), 'k')
          .then((r) => {
            settled = true;
            return r;
          });
        await jest.advanceTimersByTimeAsync(199);
        expect(settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        await expect(p).resolves.toMatchObject({ completionTokens: 1 });
      } finally {
        jest.useRealTimers();
      }
    });

    describe('retryable_once', () => {
      it('fails once then succeeds for the SAME request object', async () => {
        const req = makeRequest('[[mock:retryable_once]]', { maxTokens: 2 });

        const err = await captureError(() => adapter.complete(req, 'k'));
        expect(err).toMatchObject({
          code: 'provider_unavailable',
          retryable: true,
          statusCode: 503,
          provider: 'mock',
        });

        await expect(adapter.complete(req, 'k')).resolves.toMatchObject({
          content: 'tok1 tok2',
        });
      });

      it('fails again for a DIFFERENT request object with the same body', async () => {
        const a = makeRequest('[[mock:retryable_once]]');
        const b = makeRequest('[[mock:retryable_once]]');

        await captureError(() => adapter.complete(a, 'k'));
        const err = await captureError(() => adapter.complete(b, 'k'));
        expect(err).toMatchObject({ retryable: true });
      });

      it('has no effect on the stream path', async () => {
        const run = await drain(
          adapter.completeStream(
            makeRequest('[[mock:retryable_once]]', { maxTokens: 2 }),
            'k',
          ),
        );
        expect(run.error).toBeUndefined();
        expect(run.chunks).toHaveLength(3);
      });
    });
  });

  // -------------------------------------------------------------------------
  // completeStream()
  // -------------------------------------------------------------------------

  describe('completeStream', () => {
    it('yields one chunk per token, then a done chunk with usage', async () => {
      const run = await drain(
        adapter.completeStream(makeRequest('abcd', { maxTokens: 3 }), 'k'),
      );
      expect(run.error).toBeUndefined();
      expect(run.chunks).toEqual([
        { content: 'tok1 ', index: 0, done: false },
        { content: 'tok2 ', index: 1, done: false },
        { content: 'tok3 ', index: 2, done: false },
        {
          content: '',
          index: 3,
          done: true,
          usage: { promptTokens: 1, completionTokens: 3 },
        },
      ]);
    });

    it(`streams ${MOCK_DEFAULT_COMPLETION_TOKENS} content chunks by default`, async () => {
      const run = await drain(adapter.completeStream(makeRequest('hi'), 'k'));
      const content = run.chunks.filter((c) => !c.done);
      expect(content).toHaveLength(MOCK_DEFAULT_COMPLETION_TOKENS);
      expect(run.chunks[run.chunks.length - 1].usage?.completionTokens).toBe(
        MOCK_DEFAULT_COMPLETION_TOKENS,
      );
    });

    it('usage only appears on the final chunk', async () => {
      const run = await drain(
        adapter.completeStream(makeRequest('hi', { maxTokens: 4 }), 'k'),
      );
      const withUsage = run.chunks.filter((c) => c.usage !== undefined);
      expect(withUsage).toHaveLength(1);
      expect(withUsage[0].done).toBe(true);
    });

    it('no_usage omits usage from the final chunk', async () => {
      const run = await drain(
        adapter.completeStream(
          makeRequest('hi [[mock:no_usage]]', { maxTokens: 2 }),
          'k',
        ),
      );
      const last = run.chunks[run.chunks.length - 1];
      expect(last.done).toBe(true);
      expect(last).not.toHaveProperty('usage');
    });

    it('fail_before throws before yielding anything', async () => {
      const run = await drain(
        adapter.completeStream(makeRequest('[[mock:fail_before]]'), 'k'),
      );
      expect(run.chunks).toHaveLength(0);
      expect(run.error).toMatchObject(UNAVAILABLE);
    });

    it('fail_after=3 yields exactly 3 content chunks then throws', async () => {
      const run = await drain(
        adapter.completeStream(
          makeRequest('[[mock:fail_after=3]]', { maxTokens: 10 }),
          'k',
        ),
      );
      expect(run.chunks.map((c) => c.content)).toEqual([
        'tok1 ',
        'tok2 ',
        'tok3 ',
      ]);
      expect(run.chunks.every((c) => !c.done)).toBe(true);
      expect(run.error).toMatchObject(UNAVAILABLE);
    });

    it('fail_after=0 throws before the first chunk', async () => {
      const run = await drain(
        adapter.completeStream(makeRequest('[[mock:fail_after=0]]'), 'k'),
      );
      expect(run.chunks).toHaveLength(0);
      expect(run.error).toMatchObject(UNAVAILABLE);
    });

    it('fail_after beyond the completion length fails after the last token', async () => {
      const run = await drain(
        adapter.completeStream(
          makeRequest('[[mock:fail_after=99]]', { maxTokens: 2 }),
          'k',
        ),
      );
      expect(run.chunks).toHaveLength(2);
      expect(run.chunks.some((c) => c.done)).toBe(false);
      expect(run.error).toMatchObject(UNAVAILABLE);
    });

    it('slow=MS waits between chunks (not before the first)', async () => {
      jest.useFakeTimers();
      try {
        const it = adapter
          .completeStream(
            makeRequest('[[mock:slow=100]]', { maxTokens: 2 }),
            'k',
          )
          [Symbol.asyncIterator]();

        await expect(it.next()).resolves.toMatchObject({
          value: { content: 'tok1 ' },
        });

        let second = false;
        const p = it.next().then((r) => {
          second = true;
          return r;
        });
        await jest.advanceTimersByTimeAsync(99);
        expect(second).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        await expect(p).resolves.toMatchObject({
          value: { content: 'tok2 ' },
        });
      } finally {
        jest.useRealTimers();
      }
    });
  });

  // -------------------------------------------------------------------------
  // AbortSignal
  // -------------------------------------------------------------------------

  describe('completeStream with an AbortSignal', () => {
    afterEach(() => jest.useRealTimers());

    it('abort during slow=MS stops promptly, without waiting out the delay', async () => {
      jest.useFakeTimers();
      const controller = new AbortController();
      const it = adapter
        .completeStream(
          makeRequest('[[mock:slow=10000]]', { maxTokens: 50 }),
          'k',
          controller.signal,
        )
        [Symbol.asyncIterator]();

      await expect(it.next()).resolves.toMatchObject({
        value: { content: 'tok1 ' },
      });
      const second = it.next(); // now sleeping 10s before tok2
      await jest.advanceTimersByTimeAsync(5);
      controller.abort();

      // Resolves with no timer advance: the sleep was cut short.
      await expect(second).resolves.toEqual({ done: true, value: undefined });
      expect(jest.getTimerCount()).toBe(0);
      expect(adapter.abortObservations).toHaveLength(1);
      expect(adapter.abortObservations[0]).toMatchObject({
        model: 'mock-small',
        chunksYielded: 1,
        completionTokensPlanned: 50,
      });
    });

    it('an already-aborted signal yields nothing', async () => {
      const controller = new AbortController();
      controller.abort();
      const run = await drain(
        adapter.completeStream(makeRequest('hi'), 'k', controller.signal),
      );
      expect(run.chunks).toHaveLength(0);
      expect(run.error).toBeUndefined();
      expect(adapter.abortObservations).toHaveLength(1);
    });

    it('records the abort when the consumer aborts then calls return()', async () => {
      const controller = new AbortController();
      const it = adapter
        .completeStream(
          makeRequest('hi', { maxTokens: 5 }),
          'k',
          controller.signal,
        )
        [Symbol.asyncIterator]();
      await it.next();
      await it.next();
      controller.abort();
      await it.return?.();

      expect(adapter.abortObservations).toEqual([
        expect.objectContaining({ chunksYielded: 1 }),
      ]);
    });

    it('a stream that completes normally records no abort', async () => {
      const controller = new AbortController();
      const run = await drain(
        adapter.completeStream(
          makeRequest('hi', { maxTokens: 2 }),
          'k',
          controller.signal,
        ),
      );
      expect(run.chunks).toHaveLength(3);
      expect(adapter.abortObservations).toHaveLength(0);
    });

    it('keeps at most 100 observations', async () => {
      for (let i = 0; i < 105; i++) {
        const controller = new AbortController();
        controller.abort();
        await drain(
          adapter.completeStream(makeRequest('hi'), 'k', controller.signal),
        );
      }
      expect(adapter.abortObservations).toHaveLength(100);
    });
  });

  describe('abortableSleep', () => {
    afterEach(() => jest.useRealTimers());

    it('resolves after ms without a signal', async () => {
      jest.useFakeTimers();
      let done = false;
      const p = abortableSleep(100).then(() => {
        done = true;
      });
      await jest.advanceTimersByTimeAsync(99);
      expect(done).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await p;
      expect(done).toBe(true);
    });

    it('resolves at once on abort and clears its timer', async () => {
      jest.useFakeTimers();
      const controller = new AbortController();
      const p = abortableSleep(100_000, controller.signal);
      controller.abort();
      await expect(p).resolves.toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('resolves immediately for an already-aborted signal', async () => {
      const controller = new AbortController();
      controller.abort();
      await expect(
        abortableSleep(100_000, controller.signal),
      ).resolves.toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // mapError()
  // -------------------------------------------------------------------------

  describe('mapError', () => {
    it('keeps a GatewayError and stamps provider "mock"', () => {
      const mapped = adapter.mapError({
        code: 'rate_limit',
        message: 'slow down',
        provider: 'other',
        retryable: true,
        statusCode: 429,
      });
      expect(mapped).toEqual({
        code: 'rate_limit',
        message: 'slow down',
        provider: 'mock',
        retryable: true,
        statusCode: 429,
      });
    });

    it('maps an unknown Error to code "unknown" / 500', () => {
      expect(adapter.mapError(new Error('boom'))).toEqual({
        code: 'unknown',
        message: 'boom',
        provider: 'mock',
        retryable: false,
        statusCode: 500,
      });
    });

    it('maps a non-Error value to "Unknown error"', () => {
      expect(adapter.mapError('nope').message).toBe('Unknown error');
    });
  });
});
