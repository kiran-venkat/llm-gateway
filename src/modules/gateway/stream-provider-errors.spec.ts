/**
 * Real adapters (SDKs mocked, no network) → real StreamService → real
 * GatewayController. Proves that a provider 429 before the first chunk of a
 * streamed request becomes HTTP 429, not 500 or 200 + an SSE error event.
 */
import { EventEmitter } from 'events';
import { HttpException } from '@nestjs/common';
import { Request, Response } from 'express';
import { APIError as OpenAIAPIError } from 'openai';
import { APIError as AnthropicAPIError } from '@anthropic-ai/sdk';
import { GatewayController } from './gateway.controller';
import { GatewayService } from './gateway.service';
import { StreamService, StreamOutcome } from '../stream/stream.service';
import { OpenAIAdapter } from '../providers/adapters/openai/openai.adapter';
import { AnthropicAdapter } from '../providers/adapters/anthropic/anthropic.adapter';
import { GeminiAdapter } from '../providers/adapters/gemini/gemini.adapter';
import { IProviderAdapter } from '../../common/interfaces/provider-adapter.interface';
import { GatewayRequest } from '../../common/dto/gateway-request.dto';
import { ChatCompletionRequestDto } from './dto/chat-completion-request.dto';

const mockOpenAICreate = jest.fn();
const mockAnthropicStream = jest.fn();
const mockGeminiStream = jest.fn();

jest.mock('openai', () => {
  const actual = jest.requireActual<typeof import('openai')>('openai');
  return {
    ...actual,
    default: jest.fn().mockImplementation(() => ({
      chat: { completions: { create: mockOpenAICreate } },
    })),
  };
});

jest.mock('@anthropic-ai/sdk', () => {
  const actual =
    jest.requireActual<typeof import('@anthropic-ai/sdk')>('@anthropic-ai/sdk');
  return {
    ...actual,
    default: jest.fn().mockImplementation(() => ({
      messages: { stream: mockAnthropicStream },
    })),
  };
});

jest.mock('@google/generative-ai', () => ({
  GoogleGenerativeAI: jest.fn().mockImplementation(() => ({
    getGenerativeModel: () => ({ generateContentStream: mockGeminiStream }),
  })),
}));

/** Minimal express Response stand-in. */
class FakeResponse extends EventEmitter {
  writes: string[] = [];
  statusCode = 200;
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  status(code: number): this {
    this.statusCode = code;
    return this;
  }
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

const cases: Array<{
  name: string;
  adapter: IProviderAdapter;
  arrange429: () => void;
}> = [
  {
    name: 'openai',
    adapter: new OpenAIAdapter(),
    arrange429: () =>
      mockOpenAICreate.mockRejectedValue(
        new OpenAIAPIError(429, undefined, 'rate limited', new Headers()),
      ),
  },
  {
    name: 'anthropic',
    adapter: new AnthropicAdapter(),
    arrange429: () =>
      mockAnthropicStream.mockReturnValue({
        // eslint-disable-next-line require-yield
        async *[Symbol.asyncIterator]() {
          throw new AnthropicAPIError(
            429,
            undefined,
            'rate limited',
            new Headers(),
          );
        },
      }),
  },
  {
    name: 'gemini',
    adapter: new GeminiAdapter(),
    arrange429: () =>
      mockGeminiStream.mockRejectedValue(
        new Error('[GoogleGenerativeAI Error]: [429 Too Many Requests]'),
      ),
  },
];

describe.each(cases)(
  'streamed provider 429 before output ($name)',
  ({ adapter, arrange429 }) => {
    it('reaches the client as HTTP 429 with nothing streamed', async () => {
      arrange429();
      const outcomes: StreamOutcome[] = [];
      const streamService = new StreamService();

      // Stand-in for GatewayService.completeStream: same adapter → proxy wiring.
      const gatewayService = {
        completeStream: jest.fn(
          async (
            dto: ChatCompletionRequestDto,
            _ctx: unknown,
            res: Response,
          ) => {
            const request: GatewayRequest = {
              model: dto.model,
              messages: dto.messages,
              tenantId: 'tenant-1',
              stream: true,
            };
            const abortController = new AbortController();
            await streamService.proxy({
              chunks: adapter.completeStream(
                request,
                'sk-test',
                abortController.signal,
              ),
              response: res,
              requestId: 'req-1',
              abortController,
              estimatedPromptTokens: adapter.estimateTokens(request.messages),
              onComplete: (o) => outcomes.push(o),
            });
          },
        ),
      } as unknown as GatewayService;

      const controller = new GatewayController(gatewayService);
      const res = new FakeResponse();
      const req = { requestId: 'req-1' } as unknown as Request;

      const call = controller.chatCompletion(
        {
          model: 'some-model',
          messages: [{ role: 'user', content: 'Hello' }],
          stream: true,
        },
        { tenantId: 'tenant-1', apiKeyId: 'key-1', plan: 'pro' },
        req,
        undefined,
        undefined,
        undefined,
        undefined,
        res as unknown as Response,
      );

      await expect(call).rejects.toBeInstanceOf(HttpException);
      await call.catch((err: HttpException) => {
        expect(err.getStatus()).toBe(429);
        expect(err.getResponse()).toMatchObject({
          code: 'rate_limit',
          retryable: true,
        });
      });
      expect(res.headersSent).toBe(false);
      expect(res.writes).toEqual([]);
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]).toMatchObject({
        outcome: 'error_before_output',
        usageSource: 'estimated',
        error: { code: 'rate_limit', statusCode: 429 },
      });
    });
  },
);
