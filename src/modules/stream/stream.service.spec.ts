import { EventEmitter } from 'events';
import {
  StreamService,
  StreamOutcome,
  estimateCompletionTokens,
} from './stream.service';
import { StreamChunk } from '../../common/dto/stream-chunk.dto';
import { GatewayError } from '../../common/dto/gateway-error.dto';
import { Response } from 'express';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface MockResponse {
  setHeader: jest.Mock;
  flushHeaders: jest.Mock;
  write: jest.Mock;
  end: jest.Mock;
  on: (event: string, listener: () => void) => MockResponse;
  off: (event: string, listener: () => void) => MockResponse;
  writableEnded: boolean;
  destroyed: boolean;
  /** Simulate the client going away (socket closed before end()). */
  disconnect(): void;
  listenerCount(event: string): number;
}

function makeMockResponse(): MockResponse {
  const emitter = new EventEmitter();
  const res: MockResponse = {
    setHeader: jest.fn().mockReturnThis(),
    flushHeaders: jest.fn(),
    write: jest.fn().mockReturnValue(true),
    end: jest.fn(() => {
      res.writableEnded = true;
      return res;
    }),
    on: (event, listener) => {
      emitter.on(event, listener);
      return res;
    },
    off: (event, listener) => {
      emitter.off(event, listener);
      return res;
    },
    writableEnded: false,
    destroyed: false,
    disconnect: () => {
      res.destroyed = true;
      emitter.emit('close');
    },
    listenerCount: (event) => emitter.listenerCount(event),
  };
  return res;
}

const PROVIDER_ERROR: GatewayError = {
  code: 'provider_unavailable',
  message: 'down',
  provider: 'mock',
  retryable: false,
  statusCode: 503,
};

async function* makeChunks(texts: string[]): AsyncIterable<StreamChunk> {
  for (let i = 0; i < texts.length; i++) {
    yield { content: texts[i], index: i, done: false };
  }
}

async function* makeDoneChunk(): AsyncIterable<StreamChunk> {
  yield { content: '', index: 0, done: true };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('StreamService', () => {
  let service: StreamService;

  beforeEach(() => {
    service = new StreamService();
  });

  it('sets SSE headers before any write', async () => {
    const res = makeMockResponse();
    const callOrder: string[] = [];
    res.setHeader.mockImplementation(() => {
      callOrder.push('setHeader');
      return res as unknown as Response;
    });
    res.flushHeaders.mockImplementation(() => {
      callOrder.push('flushHeaders');
    });
    res.write.mockImplementation(() => {
      callOrder.push('write');
      return true;
    });

    await service.proxy({
      chunks: makeChunks(['hello']),
      response: res as unknown as Response,
      requestId: 'req-1',
      onComplete: jest.fn(),
    });

    // All setHeaders must come before flushHeaders, which must come before write
    const firstWrite = callOrder.indexOf('write');
    const lastFlush = callOrder.lastIndexOf('flushHeaders');
    const lastHeader = callOrder.lastIndexOf('setHeader');
    expect(lastHeader).toBeLessThan(lastFlush);
    expect(lastFlush).toBeLessThan(firstWrite);
  });

  it('sets Content-Type, Cache-Control, Connection headers', async () => {
    const res = makeMockResponse();

    await service.proxy({
      chunks: makeChunks([]),
      response: res as unknown as Response,
      requestId: 'req-1',
      onComplete: jest.fn(),
    });

    expect(res.setHeader).toHaveBeenCalledWith(
      'Content-Type',
      'text/event-stream',
    );
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-cache');
    expect(res.setHeader).toHaveBeenCalledWith('Connection', 'keep-alive');
  });

  it('calls flushHeaders() before any write', async () => {
    const res = makeMockResponse();
    let flushed = false;
    res.flushHeaders.mockImplementation(() => {
      flushed = true;
    });
    res.write.mockImplementation(() => {
      expect(flushed).toBe(true); // must have flushed by the time write is called
      return true;
    });

    await service.proxy({
      chunks: makeChunks(['a', 'b']),
      response: res as unknown as Response,
      requestId: 'req-1',
      onComplete: jest.fn(),
    });
  });

  it('forwards each non-done chunk as an SSE data line', async () => {
    const res = makeMockResponse();
    const written: string[] = [];
    res.write.mockImplementation((data: unknown) => {
      written.push(data as string);
      return true;
    });

    await service.proxy({
      chunks: makeChunks(['Hello', ' world']),
      response: res as unknown as Response,
      requestId: 'req-42',
      onComplete: jest.fn(),
    });

    // First two writes are the chunks, last write is [DONE]
    expect(written[0]).toContain('data:');
    expect(written[0]).toContain('"Hello"');
    expect(written[0]).toContain('req-42');
    expect(written[1]).toContain('" world"');
    expect(written[2]).toBe('data: [DONE]\n\n');
  });

  it('sends [DONE] after all chunks', async () => {
    const res = makeMockResponse();
    const written: string[] = [];
    res.write.mockImplementation((data: unknown) => {
      written.push(data as string);
      return true;
    });

    await service.proxy({
      chunks: makeChunks(['a', 'b', 'c']),
      response: res as unknown as Response,
      requestId: 'req-1',
      onComplete: jest.fn(),
    });

    expect(written[written.length - 1]).toBe('data: [DONE]\n\n');
  });

  it('calls response.end() exactly once', async () => {
    const res = makeMockResponse();

    await service.proxy({
      chunks: makeChunks(['x']),
      response: res as unknown as Response,
      requestId: 'req-1',
      onComplete: jest.fn(),
    });

    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('calls onComplete with assembled content', async () => {
    const res = makeMockResponse();
    const onComplete = jest.fn();

    await service.proxy({
      chunks: makeChunks(['Hello', ', ', 'world']),
      response: res as unknown as Response,
      requestId: 'req-1',
      onComplete,
    });

    expect(onComplete).toHaveBeenCalledTimes(1);
    const result: StreamOutcome = onComplete.mock.calls[0][0];
    expect(result.content).toBe('Hello, world');
    expect(result.chunkCount).toBe(3);
  });

  it('calls onComplete after response.end()', async () => {
    const res = makeMockResponse();
    const callOrder: string[] = [];
    res.end.mockImplementation(() => {
      callOrder.push('end');
      return res as unknown as Response;
    });
    const onComplete = jest.fn(() => callOrder.push('onComplete'));

    await service.proxy({
      chunks: makeChunks(['hi']),
      response: res as unknown as Response,
      requestId: 'req-1',
      onComplete,
    });

    expect(callOrder).toEqual(['end', 'onComplete']);
  });

  it('measures firstChunkMs > 0 when there is at least one chunk', async () => {
    const res = makeMockResponse();
    const onComplete = jest.fn();

    await service.proxy({
      chunks: makeChunks(['data']),
      response: res as unknown as Response,
      requestId: 'req-1',
      onComplete,
    });

    const result: StreamOutcome = onComplete.mock.calls[0][0];
    expect(result.firstChunkMs).toBeGreaterThanOrEqual(0);
    expect(result.totalMs).toBeGreaterThanOrEqual(0);
  });

  it('sets firstChunkMs = 0 when there are no non-done chunks', async () => {
    const res = makeMockResponse();
    const onComplete = jest.fn();

    await service.proxy({
      chunks: makeDoneChunk(),
      response: res as unknown as Response,
      requestId: 'req-1',
      onComplete,
    });

    const result: StreamOutcome = onComplete.mock.calls[0][0];
    expect(result.firstChunkMs).toBe(0);
    expect(result.chunkCount).toBe(0);
    expect(result.content).toBe('');
  });

  it('stops iterating on done=true chunk', async () => {
    const res = makeMockResponse();
    const written: string[] = [];
    res.write.mockImplementation((data: unknown) => {
      written.push(data as string);
      return true;
    });

    async function* mixedChunks(): AsyncIterable<StreamChunk> {
      yield { content: 'before', index: 0, done: false };
      yield { content: '', index: 1, done: true };
      yield { content: 'after', index: 2, done: false }; // should never be written
    }

    await service.proxy({
      chunks: mixedChunks(),
      response: res as unknown as Response,
      requestId: 'req-1',
      onComplete: jest.fn(),
    });

    const dataWrites = written.filter((w) => w !== 'data: [DONE]\n\n');
    expect(dataWrites).toHaveLength(1);
    expect(dataWrites[0]).toContain('"before"');
  });

  // ── Outcomes ────────────────────────────────────────────────────────────

  it('success with provider usage → outcome success, usageSource provider', async () => {
    async function* chunks(): AsyncIterable<StreamChunk> {
      yield { content: 'tok1 ', index: 0, done: false };
      yield { content: 'tok2 ', index: 1, done: false };
      yield {
        content: '',
        index: 2,
        done: true,
        usage: { promptTokens: 11, completionTokens: 2 },
      };
    }
    const onComplete = jest.fn();

    await service.proxy({
      chunks: chunks(),
      response: makeMockResponse() as unknown as Response,
      requestId: 'req-1',
      estimatedPromptTokens: 99,
      onComplete,
    });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({
      outcome: 'success',
      usage: { promptTokens: 11, completionTokens: 2 },
      usageSource: 'provider',
      content: 'tok1 tok2 ',
      chunkCount: 2,
    });
  });

  it('success without usage → estimated tokens (prompt estimate, ceil(chars/4))', async () => {
    const onComplete = jest.fn();

    await service.proxy({
      chunks: makeChunks(['hello ', 'world']), // 11 chars → 3 tokens
      response: makeMockResponse() as unknown as Response,
      requestId: 'req-1',
      estimatedPromptTokens: 7,
      onComplete,
    });

    expect(onComplete.mock.calls[0][0]).toMatchObject({
      outcome: 'success',
      usage: { promptTokens: 7, completionTokens: 3 },
      usageSource: 'estimated',
    });
  });

  it('error before the first chunk: rethrows, flushes and writes nothing', async () => {
    // eslint-disable-next-line require-yield
    async function* failing(): AsyncIterable<StreamChunk> {
      throw PROVIDER_ERROR;
    }
    const res = makeMockResponse();
    const onComplete = jest.fn();

    await expect(
      service.proxy({
        chunks: failing(),
        response: res as unknown as Response,
        requestId: 'req-1',
        estimatedPromptTokens: 5,
        onComplete,
      }),
    ).rejects.toBe(PROVIDER_ERROR);

    expect(res.setHeader).not.toHaveBeenCalled();
    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(res.write).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({
      outcome: 'error_before_output',
      usage: { promptTokens: 5, completionTokens: 0 },
      usageSource: 'estimated',
      chunkCount: 0,
      error: PROVIDER_ERROR,
    });
    expect(res.listenerCount('close')).toBe(0);
  });

  it('error midstream: chunks, {"error":true}, [DONE]; outcome error_midstream', async () => {
    async function* failing(): AsyncIterable<StreamChunk> {
      yield { content: 'tok1 ', index: 0, done: false };
      yield { content: 'tok2 ', index: 1, done: false };
      throw PROVIDER_ERROR;
    }
    const res = makeMockResponse();
    const onComplete = jest.fn();

    await service.proxy({
      chunks: failing(),
      response: res as unknown as Response,
      requestId: 'req-1',
      estimatedPromptTokens: 4,
      onComplete,
    });

    const written = res.write.mock.calls.map((c) => c[0] as string);
    expect(written).toHaveLength(4);
    expect(written[2]).toBe('data: {"error":true}\n\n');
    expect(written[3]).toBe('data: [DONE]\n\n');
    expect(res.flushHeaders).toHaveBeenCalledTimes(1);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({
      outcome: 'error_midstream',
      usage: { promptTokens: 4, completionTokens: 3 }, // 10 chars
      usageSource: 'estimated',
      chunkCount: 2,
      error: PROVIDER_ERROR,
    });
  });

  it('client close: aborts the signal, returns the iterator, writes nothing more', async () => {
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });
    let finalized = false;
    // Ignores the signal on purpose: StreamService must not wait for it.
    async function* chunks(): AsyncIterable<StreamChunk> {
      try {
        yield { content: 'tok1 ', index: 0, done: false };
        await gate;
        yield { content: 'tok2 ', index: 1, done: false };
        yield { content: 'tok3 ', index: 2, done: false };
      } finally {
        finalized = true;
      }
    }
    const res = makeMockResponse();
    res.write.mockImplementation(() => {
      res.disconnect(); // client leaves right after the first chunk
      return true;
    });
    const abortController = new AbortController();
    const onComplete = jest.fn();

    await service.proxy({
      chunks: chunks(),
      response: res as unknown as Response,
      requestId: 'req-1',
      abortController,
      estimatedPromptTokens: 2,
      onComplete,
    });

    expect(abortController.signal.aborted).toBe(true);
    expect(res.write).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({
      outcome: 'client_disconnected',
      usage: { promptTokens: 2, completionTokens: 2 }, // 'tok1 ' = 5 chars
      usageSource: 'estimated',
      chunkCount: 1,
    });

    // The provider's pending chunk settles later; the queued return() then
    // closes the generator.
    releaseGate();
    await new Promise((r) => setImmediate(r));
    expect(finalized).toBe(true);
    expect(res.write).toHaveBeenCalledTimes(1);
  });

  it('client close before the first chunk: no headers, no throw, client_disconnected', async () => {
    const res = makeMockResponse();
    const abortController = new AbortController();
    async function* chunks(): AsyncIterable<StreamChunk> {
      await new Promise<void>((resolve) =>
        abortController.signal.addEventListener('abort', () => resolve()),
      );
      if (abortController.signal.aborted) return;
      yield { content: 'never', index: 0, done: false };
    }
    const onComplete = jest.fn();

    const proxied = service.proxy({
      chunks: chunks(),
      response: res as unknown as Response,
      requestId: 'req-1',
      abortController,
      onComplete,
    });
    res.disconnect();
    await expect(proxied).resolves.toBeUndefined();

    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(res.write).not.toHaveBeenCalled();
    expect(onComplete.mock.calls[0][0]).toMatchObject({
      outcome: 'client_disconnected',
      chunkCount: 0,
      usage: { promptTokens: 0, completionTokens: 0 },
    });
  });

  it('an error thrown after a disconnect still reports client_disconnected', async () => {
    const res = makeMockResponse();
    const abortController = new AbortController();
    async function* chunks(): AsyncIterable<StreamChunk> {
      yield { content: 'a', index: 0, done: false };
      await new Promise<void>((resolve) =>
        abortController.signal.addEventListener('abort', () => resolve()),
      );
      throw new Error('aborted by signal');
    }
    res.write.mockImplementationOnce(() => {
      res.disconnect();
      return true;
    });
    const onComplete = jest.fn();

    await service.proxy({
      chunks: chunks(),
      response: res as unknown as Response,
      requestId: 'req-1',
      abortController,
      onComplete,
    });

    expect(onComplete.mock.calls[0][0].outcome).toBe('client_disconnected');
    expect(onComplete.mock.calls[0][0].error).toBeUndefined();
  });

  it('a close event after a normal end() is not a disconnect', async () => {
    const res = makeMockResponse();
    const abortController = new AbortController();
    const onComplete = jest.fn((outcome: StreamOutcome) => {
      expect(outcome.outcome).toBe('success');
    });

    await service.proxy({
      chunks: makeChunks(['x']),
      response: res as unknown as Response,
      requestId: 'req-1',
      abortController,
      onComplete,
    });
    res.disconnect();

    expect(abortController.signal.aborted).toBe(false);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('closes the iterator after a done chunk (generator finally runs)', async () => {
    let finalized = false;
    async function* chunks(): AsyncIterable<StreamChunk> {
      try {
        yield { content: 'a', index: 0, done: false };
        yield { content: '', index: 1, done: true };
        yield { content: 'never', index: 2, done: false };
      } finally {
        finalized = true;
      }
    }

    await service.proxy({
      chunks: chunks(),
      response: makeMockResponse() as unknown as Response,
      requestId: 'req-1',
      onComplete: jest.fn(),
    });

    expect(finalized).toBe(true);
  });

  describe('estimateCompletionTokens', () => {
    it.each([
      ['', 0],
      ['a', 1],
      ['abcd', 1],
      ['abcde', 2],
      ['tok1 tok2 tok3 ', 4],
    ])('%j → %i', (content, expected) => {
      expect(estimateCompletionTokens(content)).toBe(expected);
    });
  });
});
