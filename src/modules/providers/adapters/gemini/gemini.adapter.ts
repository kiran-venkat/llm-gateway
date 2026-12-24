import { GoogleGenerativeAI } from '@google/generative-ai';
import { IProviderAdapter } from '../../../../common/interfaces/provider-adapter.interface';
import {
  GatewayRequest,
  Message,
} from '../../../../common/dto/gateway-request.dto';
import { GatewayResponse } from '../../../../common/dto/gateway-response.dto';
import {
  StreamChunk,
  StreamChunkUsageUpdate,
} from '../../../../common/dto/stream-chunk.dto';
import { GatewayError } from '../../../../common/dto/gateway-error.dto';

type GeminiRole = 'user' | 'model';

interface GeminiMessage {
  role: GeminiRole;
  parts: [{ text: string }];
}

export class GeminiAdapter implements IProviderAdapter {
  readonly name = 'gemini';

  async complete(
    request: GatewayRequest,
    apiKey: string,
  ): Promise<GatewayResponse> {
    try {
      const genai = new GoogleGenerativeAI(apiKey);
      const model = genai.getGenerativeModel(this.modelParams(request));
      const geminiMessages = this.translateMessages(request.messages);

      const resp = await model.generateContent({ contents: geminiMessages });

      const candidate = resp.response.candidates?.[0];
      const content = candidate?.content?.parts?.[0]?.text ?? '';

      return {
        content,
        model: request.model,
        provider: 'gemini',
        promptTokens: resp.response.usageMetadata?.promptTokenCount ?? 0,
        completionTokens:
          resp.response.usageMetadata?.candidatesTokenCount ?? 0,
        totalTokens: resp.response.usageMetadata?.totalTokenCount ?? 0,
        finishReason: this.mapFinishReason(candidate?.finishReason),
      };
    } catch (err: unknown) {
      throw this.mapError(err);
    }
  }

  /**
   * Usage: the last `usageMetadata` seen (cumulative `promptTokenCount`,
   * `candidatesTokenCount`) goes on the done chunk. `signal` is passed as the
   * request options, which aborts the HTTP request (Google may still bill
   * work already done server-side). Any SDK error, before or after the first
   * chunk, is rethrown as a GatewayError, except after an abort, where the
   * stream just ends (the client already left).
   */
  async *completeStream(
    request: GatewayRequest,
    apiKey: string,
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    try {
      const genai = new GoogleGenerativeAI(apiKey);
      const model = genai.getGenerativeModel(this.modelParams(request));
      const geminiMessages = this.translateMessages(request.messages);

      const streamResp = await model.generateContentStream(
        { contents: geminiMessages },
        { signal },
      );
      // The SDK also aggregates the stream into `response`, which rejects
      // when the stream fails or is aborted. Nothing awaits it here, so
      // swallow that rejection; the error surfaces through `stream`.
      Promise.resolve(streamResp.response).catch(() => undefined);

      let chunkIndex = 0;
      const usage: StreamChunkUsageUpdate = {};

      for await (const chunk of streamResp.stream) {
        const meta = chunk.usageMetadata;
        if (meta) {
          if (typeof meta.promptTokenCount === 'number') {
            usage.promptTokens = meta.promptTokenCount;
          }
          if (typeof meta.candidatesTokenCount === 'number') {
            usage.completionTokens = meta.candidatesTokenCount;
          }
        }
        const content = chunk.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
        if (!content) continue;

        yield {
          content,
          index: chunkIndex++,
          done: false,
        };
      }

      if (signal?.aborted) return;

      const hasUsage =
        usage.promptTokens !== undefined ||
        usage.completionTokens !== undefined;
      yield {
        content: '',
        index: chunkIndex,
        done: true,
        ...(hasUsage && { usage }),
      };
    } catch (err: unknown) {
      if (signal?.aborted) return;
      throw this.mapError(err);
    }
  }

  /**
   * Model name plus generationConfig. maxOutputTokens carries the max_tokens
   * the gateway reserved credits for (D5), so the reservation stays an upper
   * bound; without it Gemini would use its own (much larger) default.
   */
  modelParams(request: GatewayRequest): {
    model: string;
    generationConfig?: { maxOutputTokens?: number; temperature?: number };
  } {
    const generationConfig = {
      ...(request.maxTokens !== undefined && {
        maxOutputTokens: request.maxTokens,
      }),
      ...(request.temperature !== undefined && {
        temperature: request.temperature,
      }),
    };
    return Object.keys(generationConfig).length > 0
      ? { model: request.model, generationConfig }
      : { model: request.model };
  }

  estimateTokens(messages: Message[]): number {
    return Math.ceil(
      messages.reduce((sum, m) => sum + m.content.length, 0) / 4,
    );
  }

  mapError(error: unknown): GatewayError {
    const message = error instanceof Error ? error.message : String(error);

    // Google Generative AI SDK does not expose structured error codes or typed
    // error classes — status codes are embedded in the message string.
    // String matching is the only reliable detection method available.
    // Replace with structured checks if a future SDK version adds them.
    if (message.includes('429')) {
      return {
        code: 'rate_limit',
        message,
        provider: 'gemini',
        retryable: true,
        statusCode: 429,
      };
    }
    if (message.includes('401')) {
      return {
        code: 'auth_error',
        message,
        provider: 'gemini',
        retryable: false,
        statusCode: 401,
      };
    }
    if (message.includes('404')) {
      return {
        code: 'invalid_model',
        message,
        provider: 'gemini',
        retryable: false,
        statusCode: 400,
      };
    }
    if (message.includes('503')) {
      return {
        code: 'provider_unavailable',
        message,
        provider: 'gemini',
        retryable: true,
        statusCode: 503,
      };
    }
    if (message.toLowerCase().includes('context')) {
      return {
        code: 'context_too_long',
        message,
        provider: 'gemini',
        retryable: false,
        statusCode: 400,
      };
    }

    return {
      code: 'unknown',
      message,
      provider: 'gemini',
      retryable: false,
      statusCode: 500,
    };
  }

  /**
   * Translate GatewayRequest messages → Gemini content array.
   *
   * Rules applied in order:
   * 1. Extract system message and prepend to first user message text.
   * 2. Map roles: 'user' → 'user', 'assistant' → 'model', drop 'system'.
   * 3. Enforce alternating turns: insert empty opposite-role messages where needed.
   * 4. If first message is 'model', prepend an empty 'user' message.
   */
  translateMessages(messages: Message[]): GeminiMessage[] {
    // ── Step 1: extract system content ──────────────────────────────────────
    const systemContent = messages.find((m) => m.role === 'system')?.content;

    // ── Step 2: map roles, drop system messages ──────────────────────────────
    const mapped: GeminiMessage[] = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));

    // ── Step 3: prepend system content to first user message ─────────────────
    // Mutates the GeminiMessage object in place — safe because `mapped` is a
    // local array created above; the original request.messages are not touched.
    if (systemContent) {
      const firstUser = mapped.find((m) => m.role === 'user');
      if (firstUser) {
        firstUser.parts[0].text = `${systemContent}\n\n${firstUser.parts[0].text}`;
      }
    }

    // ── Step 4: enforce first message is 'user' ──────────────────────────────
    if (mapped.length > 0 && mapped[0].role === 'model') {
      mapped.unshift({ role: 'user', parts: [{ text: '' }] });
    }

    // ── Step 5: enforce alternating turns ────────────────────────────────────
    const result: GeminiMessage[] = [];
    for (const msg of mapped) {
      const prev = result[result.length - 1];
      if (prev && prev.role === msg.role) {
        // Insert empty message of the opposite role
        const filler: GeminiRole = msg.role === 'user' ? 'model' : 'user';
        result.push({ role: filler, parts: [{ text: '' }] });
      }
      result.push(msg);
    }

    return result;
  }

  private mapFinishReason(
    reason: string | undefined,
  ): 'stop' | 'length' | 'error' {
    if (reason === 'MAX_TOKENS') return 'length';
    return 'stop';
  }
}
