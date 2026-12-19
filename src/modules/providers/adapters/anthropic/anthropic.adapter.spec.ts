import Anthropic, { APIError } from '@anthropic-ai/sdk';
import { AnthropicAdapter } from './anthropic.adapter';
import { EventEmitter } from 'events';
import { Response } from 'express';
import { GatewayRequest } from '../../../../common/dto/gateway-request.dto';
import { StreamService } from '../../../stream/stream.service';

// ---------------------------------------------------------------------------
// Mock the Anthropic SDK constructor
// ---------------------------------------------------------------------------

const mockCreate = jest.fn();
const mockStream = jest.fn();

jest.mock('@anthropic-ai/sdk', () => {
  const actual =
    jest.requireActual<typeof import('@anthropic-ai/sdk')>('@anthropic-ai/sdk');
  return {
    ...actual,
    default: jest.fn().mockImplementation(() => ({
      messages: { create: mockCreate, stream: mockStream },
    })),
  };
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeMessage(
  overrides: Partial<Anthropic.Message> = {},
): Anthropic.Message {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'hello world test', citations: null }],
    model: 'claude-haiku-4-5-20251001',
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: 10,
      output_tokens: 3,
    } as Anthropic.Usage,
    ...overrides,
  } as Anthropic.Message;
}

function makeApiError(status: number, message = 'err'): APIError {
  return new APIError(status, undefined, message, new Headers());
}

/** Minimal express Response stand-in that records SSE writes. */
class PassThroughResponse extends EventEmitter {
  writes: string[] = [];
  writableEnded = false;
  destroyed = false;
  headersSent = false;
  setHeader(): this {
    return this;
  }
  flushHeaders(): void {
    this.headersSent = true;
  }
  write(chunk: string): boolean {
    this.writes.push(chunk);
    return true;
  }
  end(): this {
    this.writableEnded = true;
    return this;
  }
}

// ---------------------------------------------------------------------------
// Unit tests — mocked SDK
// ---------------------------------------------------------------------------

describe('AnthropicAdapter (unit)', () => {
  let adapter: AnthropicAdapter;
  const FAKE_KEY = 'sk-ant-test';

  beforeEach(() => {
    adapter = new AnthropicAdapter();
    mockCreate.mockReset();
    mockStream.mockReset();
  });

  // ── complete() ────────────────────────────────────────────────────────────

  describe('complete()', () => {
    it('translates system message to top-level param, not in messages[]', async () => {
      let capturedArgs: Anthropic.MessageCreateParamsNonStreaming | undefined;
      mockCreate.mockImplementation(
        async (args: Anthropic.MessageCreateParamsNonStreaming) => {
          capturedArgs = args;
          return makeMessage();
        },
      );

      const request: GatewayRequest = {
        model: 'claude-haiku-4-5-20251001',
        messages: [
          { role: 'system', content: 'You are a helpful assistant.' },
          { role: 'user', content: 'Hello' },
        ],
        tenantId: 'tenant-1',
      };

      await adapter.complete(request, FAKE_KEY);

      expect(capturedArgs?.system).toBe('You are a helpful assistant.');
      expect(capturedArgs?.messages).toHaveLength(1);
      expect(capturedArgs?.messages[0].role).toBe('user');
    });

    it('maps input_tokens → promptTokens and output_tokens → completionTokens', async () => {
      mockCreate.mockResolvedValue(
        makeMessage({
          usage: { input_tokens: 42, output_tokens: 7 } as Anthropic.Usage,
        }),
      );

      const request: GatewayRequest = {
        model: 'claude-haiku-4-5-20251001',
        messages: [{ role: 'user', content: 'Hi' }],
        tenantId: 'tenant-1',
      };

      const result = await adapter.complete(request, FAKE_KEY);

      expect(result.promptTokens).toBe(42);
      expect(result.completionTokens).toBe(7);
      expect(result.totalTokens).toBe(49);
    });

    it("maps stop_reason 'end_turn' → finishReason 'stop'", async () => {
      mockCreate.mockResolvedValue(makeMessage({ stop_reason: 'end_turn' }));

      const request: GatewayRequest = {
        model: 'claude-haiku-4-5-20251001',
        messages: [{ role: 'user', content: 'Hi' }],
        tenantId: 'tenant-1',
      };

      const result = await adapter.complete(request, FAKE_KEY);
      expect(result.finishReason).toBe('stop');
    });

    it("maps stop_reason 'max_tokens' → finishReason 'length'", async () => {
      mockCreate.mockResolvedValue(makeMessage({ stop_reason: 'max_tokens' }));

      const request: GatewayRequest = {
        model: 'claude-haiku-4-5-20251001',
        messages: [{ role: 'user', content: 'Hi' }],
        tenantId: 'tenant-1',
      };

      const result = await adapter.complete(request, FAKE_KEY);
      expect(result.finishReason).toBe('length');
    });
  });

  // ── completeStream() ──────────────────────────────────────────────────────

  describe('completeStream()', () => {
    async function* fakeStream(): AsyncIterable<Anthropic.MessageStreamEvent> {
      yield {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'hello' },
      };
      yield {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: ' world' },
      };
    }

    beforeEach(() => {
      mockStream.mockReturnValue({ [Symbol.asyncIterator]: fakeStream });
    });

    it('yields correct StreamChunks for each text_delta event', async () => {
      const request: GatewayRequest = {
        model: 'claude-haiku-4-5-20251001',
        messages: [{ role: 'user', content: 'Hi' }],
        tenantId: 'tenant-1',
      };

      const chunks = [];
      for await (const chunk of adapter.completeStream(request, FAKE_KEY)) {
        chunks.push(chunk);
      }

      expect(chunks[0]).toEqual({ content: 'hello', index: 0, done: false });
      expect(chunks[1]).toEqual({ content: ' world', index: 1, done: false });
    });

    it('final chunk has done: true, empty content, and correct index', async () => {
      const request: GatewayRequest = {
        model: 'claude-haiku-4-5-20251001',
        messages: [{ role: 'user', content: 'Hi' }],
        tenantId: 'tenant-1',
      };

      const chunks = [];
      for await (const chunk of adapter.completeStream(request, FAKE_KEY)) {
        chunks.push(chunk);
      }

      const last = chunks[chunks.length - 1];
      expect(last.done).toBe(true);
      expect(last.content).toBe('');
      expect(last.index).toBe(2); // two text_delta events → final at index 2
    });
  });

  describe('completeStream() — usage, signal, errors', () => {
    const request: GatewayRequest = {
      model: 'claude-haiku-4-5-20251001',
      messages: [{ role: 'user', content: 'Hi' }],
      tenantId: 'tenant-1',
    };

    type Event = Anthropic.MessageStreamEvent;

    const messageStart = (inputTokens: number): Event =>
      ({
        type: 'message_start',
        message: makeMessage({
          content: [],
          stop_reason: null,
          usage: {
            input_tokens: inputTokens,
            output_tokens: 1,
          } as Anthropic.Usage,
        }),
      }) as Event;
    const textDelta = (text: string): Event => ({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    });
    const messageDelta = (outputTokens: number): Event =>
      ({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: outputTokens },
      }) as unknown as Event;
    const messageStop: Event = { type: 'message_stop' };

    /** A MessageStream look-alike: iterates `events`, then throws `error`. */
    function streamOf(events: Event[], error?: unknown, onEnd?: () => void) {
      return {
        async *[Symbol.asyncIterator]() {
          for (const e of events) yield e;
          onEnd?.();
          if (error !== undefined) throw error;
        },
      };
    }

    async function collect(
      signal?: AbortSignal,
    ): Promise<
      import('../../../../common/dto/stream-chunk.dto').StreamChunk[]
    > {
      const out = [];
      for await (const c of adapter.completeStream(request, FAKE_KEY, signal)) {
        out.push(c);
      }
      return out;
    }

    it('yields promptTokens from message_start at once, completion from message_delta, both on done', async () => {
      mockStream.mockReturnValue(
        streamOf([
          messageStart(25),
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '', citations: null },
          } as Event,
          textDelta('hello'),
          textDelta(' world'),
          { type: 'content_block_stop', index: 0 },
          messageDelta(9),
          messageStop,
        ]),
      );

      const chunks = await collect();

      expect(chunks).toEqual([
        { content: '', index: 0, done: false, usage: { promptTokens: 25 } },
        { content: 'hello', index: 0, done: false },
        { content: ' world', index: 1, done: false },
        {
          content: '',
          index: 2,
          done: true,
          usage: { promptTokens: 25, completionTokens: 9 },
        },
      ]);
    });

    it('forwards the signal as the request options of messages.stream()', async () => {
      mockStream.mockReturnValue(streamOf([textDelta('x')]));
      const controller = new AbortController();

      await collect(controller.signal);

      expect(mockStream).toHaveBeenCalledTimes(1);
      const [params, options] = mockStream.mock.calls[0] as [
        Record<string, unknown>,
        { signal?: AbortSignal },
      ];
      expect(params).toMatchObject({ max_tokens: 1024 });
      expect(options.signal).toBe(controller.signal);
    });

    it('maps a 429 thrown before the first chunk to a GatewayError', async () => {
      mockStream.mockReturnValue(streamOf([], makeApiError(429, 'slow down')));

      await expect(collect()).rejects.toMatchObject({
        code: 'rate_limit',
        statusCode: 429,
        retryable: true,
        provider: 'anthropic',
      });
    });

    it('maps a 429 thrown synchronously by messages.stream() to a GatewayError', async () => {
      mockStream.mockImplementation(() => {
        throw makeApiError(429, 'slow down');
      });

      await expect(collect()).rejects.toMatchObject({ statusCode: 429 });
    });

    it('maps a mid-stream error after message_start to a GatewayError', async () => {
      mockStream.mockReturnValue(
        streamOf(
          [messageStart(25), textDelta('partial')],
          makeApiError(529, 'overloaded'),
        ),
      );
      const seen: string[] = [];

      await expect(
        (async () => {
          for await (const c of adapter.completeStream(request, FAKE_KEY)) {
            seen.push(c.content);
          }
        })(),
      ).rejects.toMatchObject({
        code: 'provider_unavailable',
        statusCode: 503,
      });
      expect(seen).toEqual(['', 'partial']);
    });

    it('ends quietly (no throw, no done chunk) when the signal was aborted', async () => {
      const controller = new AbortController();
      mockStream.mockReturnValue(
        streamOf(
          [messageStart(25), textDelta('partial')],
          new Error('Request was aborted.'),
          () => controller.abort(),
        ),
      );

      const chunks = await collect(controller.signal);

      expect(chunks.map((c) => c.content)).toEqual(['', 'partial']);
      expect(chunks.some((c) => c.done)).toBe(false);
    });
  });

  describe('completeStream() through StreamService', () => {
    it('mid-stream error after message_start → error_midstream, provider prompt, estimated completion', async () => {
      const events: Anthropic.MessageStreamEvent[] = [
        {
          type: 'message_start',
          message: makeMessage({
            content: [],
            stop_reason: null,
            usage: { input_tokens: 25, output_tokens: 1 } as Anthropic.Usage,
          }),
        } as Anthropic.MessageStreamEvent,
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'tok1 ' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'tok2 ' },
        },
      ];
      mockStream.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          for (const e of events) yield e;
          throw makeApiError(529, 'overloaded');
        },
      });

      const res = new PassThroughResponse();
      const onComplete = jest.fn();
      const controller = new AbortController();
      const request: GatewayRequest = {
        model: 'claude-haiku-4-5-20251001',
        messages: [{ role: 'user', content: 'Hi there' }],
        tenantId: 'tenant-1',
      };

      await new StreamService().proxy({
        chunks: adapter.completeStream(request, FAKE_KEY, controller.signal),
        response: res as unknown as Response,
        requestId: 'req-1',
        abortController: controller,
        estimatedPromptTokens: adapter.estimateTokens(request.messages),
        onComplete,
      });

      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onComplete.mock.calls[0][0]).toMatchObject({
        outcome: 'error_midstream',
        usage: { promptTokens: 25, completionTokens: 3 }, // 'tok1 tok2 ' = 10 chars
        usageSource: 'estimated',
        chunkCount: 2,
        error: { code: 'provider_unavailable', statusCode: 503 },
      });
      // The usage-only chunk was not written: 2 content lines + error + [DONE].
      expect(res.writes).toHaveLength(4);
      expect(res.writes[2]).toBe('data: {"error":true}\n\n');
    });
  });

  // ── mapError() ────────────────────────────────────────────────────────────

  describe('mapError()', () => {
    it('maps status 401 → auth_error, retryable: false', () => {
      const result = adapter.mapError(makeApiError(401));
      expect(result.code).toBe('auth_error');
      expect(result.retryable).toBe(false);
      expect(result.statusCode).toBe(401);
    });

    it('maps status 404 → invalid_model, statusCode 400', () => {
      const result = adapter.mapError(makeApiError(404));
      expect(result.code).toBe('invalid_model');
      expect(result.retryable).toBe(false);
      expect(result.statusCode).toBe(400);
    });

    it('maps status 429 → rate_limit, retryable: true', () => {
      const result = adapter.mapError(makeApiError(429));
      expect(result.code).toBe('rate_limit');
      expect(result.retryable).toBe(true);
      expect(result.statusCode).toBe(429);
    });

    it('maps status 529 → provider_unavailable, statusCode 503', () => {
      const result = adapter.mapError(makeApiError(529));
      expect(result.code).toBe('provider_unavailable');
      expect(result.retryable).toBe(true);
      expect(result.statusCode).toBe(503);
    });

    it("maps status 400 with 'context' in message → context_too_long", () => {
      const result = adapter.mapError(
        makeApiError(400, 'context window exceeded'),
      );
      expect(result.code).toBe('context_too_long');
      expect(result.retryable).toBe(false);
    });

    it('maps unknown error → unknown, retryable: false, statusCode 500', () => {
      const result = adapter.mapError(new Error('something went wrong'));
      expect(result.code).toBe('unknown');
      expect(result.retryable).toBe(false);
      expect(result.statusCode).toBe(500);
    });

    it('sets provider: anthropic on all errors', () => {
      expect(adapter.mapError(makeApiError(401)).provider).toBe('anthropic');
      expect(adapter.mapError(new Error('x')).provider).toBe('anthropic');
    });
  });

  // ── estimateTokens() ──────────────────────────────────────────────────────

  describe('estimateTokens()', () => {
    it('returns a positive number for non-empty messages', () => {
      const result = adapter.estimateTokens([
        { role: 'user', content: 'Hello, how are you today?' },
      ]);
      expect(result).toBeGreaterThan(0);
    });

    it('returns 0 for empty messages array', () => {
      expect(adapter.estimateTokens([])).toBe(0);
    });

    it('uses ~4 chars per token heuristic', () => {
      // 40 chars → ceil(40/4) = 10
      const result = adapter.estimateTokens([
        { role: 'user', content: 'a'.repeat(40) },
      ]);
      expect(result).toBe(10);
    });
  });
});

// ---------------------------------------------------------------------------
// Integration test — real API, skip if key absent
// ---------------------------------------------------------------------------

describe('AnthropicAdapter (integration)', () => {
  const apiKey = process.env.ANTHROPIC_API_KEY ?? '';
  const runTest = apiKey ? it : it.skip;

  runTest(
    'complete() returns real content and token counts',
    async () => {
      // Bypass the module-level mock for integration tests
      jest.unmock('@anthropic-ai/sdk');
      jest.resetModules();

      const { AnthropicAdapter: RealAdapter } =
        await import('./anthropic.adapter');
      const adapter = new RealAdapter();

      const request: GatewayRequest = {
        model: 'claude-haiku-4-5-20251001',
        messages: [
          {
            role: 'user',
            content: 'Reply with exactly three words: hello world test',
          },
        ],
        maxTokens: 20,
        tenantId: 'integration-test',
      };

      const result = await adapter.complete(request, apiKey);

      expect(typeof result.content).toBe('string');
      expect(result.content.length).toBeGreaterThan(0);
      expect(result.provider).toBe('anthropic');
      expect(result.promptTokens).toBeGreaterThan(0);
      expect(result.completionTokens).toBeGreaterThan(0);
      expect(result.totalTokens).toBe(
        result.promptTokens + result.completionTokens,
      );
      expect(['stop', 'length']).toContain(result.finishReason);

      console.log(
        '[integration] Anthropic response:',
        JSON.stringify(result, null, 2),
      );
    },
    15_000,
  );
});
