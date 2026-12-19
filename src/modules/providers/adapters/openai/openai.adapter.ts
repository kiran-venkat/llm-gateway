import OpenAI, { APIError } from 'openai';
import { IProviderAdapter } from '../../../../common/interfaces/provider-adapter.interface';
import {
  GatewayRequest,
  Message,
} from '../../../../common/dto/gateway-request.dto';
import { GatewayResponse } from '../../../../common/dto/gateway-response.dto';
import {
  StreamChunk,
  StreamChunkUsage,
} from '../../../../common/dto/stream-chunk.dto';
import { GatewayError } from '../../../../common/dto/gateway-error.dto';

export class OpenAIAdapter implements IProviderAdapter {
  readonly name = 'openai';

  async complete(
    request: GatewayRequest,
    apiKey: string,
  ): Promise<GatewayResponse> {
    try {
      const client = new OpenAI({ apiKey });

      const resp = await client.chat.completions.create({
        model: request.model,
        messages: request.messages,
        ...(request.maxTokens !== undefined && {
          max_tokens: request.maxTokens,
        }),
        ...(request.temperature !== undefined && {
          temperature: request.temperature,
        }),
      });

      return {
        content: resp.choices[0].message.content ?? '',
        model: resp.model,
        provider: 'openai',
        promptTokens: resp.usage?.prompt_tokens ?? 0,
        completionTokens: resp.usage?.completion_tokens ?? 0,
        totalTokens: resp.usage?.total_tokens ?? 0,
        finishReason: this.mapFinishReason(resp.choices[0].finish_reason),
      };
    } catch (err: unknown) {
      throw this.mapError(err);
    }
  }

  /**
   * Streams with `stream_options.include_usage`, so OpenAI sends one extra
   * chunk with an empty `choices` array and the final `usage`; it is put on
   * the done chunk. `signal` aborts the HTTP request. Any SDK error, before
   * or after the first chunk, is rethrown as a GatewayError, except after an
   * abort, where the stream just ends (the client already left).
   */
  async *completeStream(
    request: GatewayRequest,
    apiKey: string,
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    try {
      const client = new OpenAI({ apiKey });

      const stream = await client.chat.completions.create(
        {
          model: request.model,
          messages: request.messages,
          ...(request.maxTokens !== undefined && {
            max_tokens: request.maxTokens,
          }),
          ...(request.temperature !== undefined && {
            temperature: request.temperature,
          }),
          stream: true,
          stream_options: { include_usage: true },
        },
        { signal },
      );

      let chunkIndex = 0;
      let usage: StreamChunkUsage | undefined;

      for await (const chunk of stream) {
        if (chunk.usage) {
          usage = {
            promptTokens: chunk.usage.prompt_tokens,
            completionTokens: chunk.usage.completion_tokens,
          };
        }
        const content = chunk.choices[0]?.delta?.content;
        // Skip empty/null deltas: OpenAI sends these on the first and last
        // chunks, and the usage chunk has no choices at all.
        if (!content) continue;

        yield {
          content,
          index: chunkIndex++,
          done: false,
        };
      }

      if (signal?.aborted) return;

      yield {
        content: '',
        index: chunkIndex,
        done: true,
        ...(usage && { usage }),
      };
    } catch (err: unknown) {
      if (signal?.aborted) return;
      throw this.mapError(err);
    }
  }

  estimateTokens(messages: Message[]): number {
    return Math.ceil(
      messages.reduce((sum, m) => sum + m.content.length, 0) / 4,
    );
  }

  mapError(error: unknown): GatewayError {
    if (error instanceof APIError) {
      const message = error.message;

      if (error.status === 401) {
        return {
          code: 'auth_error',
          message,
          provider: 'openai',
          retryable: false,
          statusCode: 401,
        };
      }

      if (error.status === 404) {
        return {
          code: 'invalid_model',
          message,
          provider: 'openai',
          retryable: false,
          statusCode: 400,
        };
      }

      if (error.status === 429) {
        return {
          code: 'rate_limit',
          message,
          provider: 'openai',
          retryable: true,
          statusCode: 429,
        };
      }

      if (
        error.status === 500 ||
        error.status === 502 ||
        error.status === 503
      ) {
        return {
          code: 'provider_unavailable',
          message,
          provider: 'openai',
          retryable: true,
          statusCode: 503,
        };
      }

      if (error.status === 400 && message.includes('context_length')) {
        return {
          code: 'context_too_long',
          message,
          provider: 'openai',
          retryable: false,
          statusCode: 400,
        };
      }
    }

    const message = error instanceof Error ? error.message : 'Unknown error';

    return {
      code: 'unknown',
      message,
      provider: 'openai',
      retryable: false,
      statusCode: 500,
    };
  }

  private mapFinishReason(reason: string | null): 'stop' | 'length' | 'error' {
    if (reason === 'length') return 'length';
    return 'stop';
  }
}
