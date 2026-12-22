import { IProviderAdapter } from '../../../../common/interfaces/provider-adapter.interface';
import {
  GatewayRequest,
  Message,
} from '../../../../common/dto/gateway-request.dto';
import { GatewayResponse } from '../../../../common/dto/gateway-response.dto';
import { StreamChunk } from '../../../../common/dto/stream-chunk.dto';
import {
  GatewayError,
  isGatewayError,
} from '../../../../common/dto/gateway-error.dto';

/** Completion length when the caller does not send max_tokens. */
export const MOCK_DEFAULT_COMPLETION_TOKENS = 50;

/** Matches `[[mock:name]]` and `[[mock:name=value]]`. */
const DIRECTIVE_PATTERN = /\[\[mock:([a-z_]+)(?:=([^\]]*))?\]\]/g;

export interface MockScenario {
  failBefore: boolean;
  /** Content chunks to emit before failing; undefined = do not fail midway. */
  failAfter?: number;
  /** Delay in ms between stream chunks, and once before complete() returns. */
  slowMs?: number;
  noUsage: boolean;
  retryableOnce: boolean;
  /**
   * Extra completion tokens beyond max_tokens, to simulate hidden reasoning
   * tokens (plan 4.7). The provider reports max_tokens + N completion tokens.
   */
  overrunTokens?: number;
}

export interface ParsedMockRequest {
  scenario: MockScenario;
  /** Messages with every directive removed from their content. */
  messages: Message[];
}

function toNonNegativeInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

function stripDirectives(content: string): string {
  return content.replace(DIRECTIVE_PATTERN, '').trim();
}

/**
 * Read scenario directives from the LAST user message, then strip directives
 * from every message so they never count towards tokens.
 * Unknown directive names are ignored (and still stripped).
 */
export function parseMockRequest(messages: Message[]): ParsedMockRequest {
  const scenario: MockScenario = {
    failBefore: false,
    noUsage: false,
    retryableOnce: false,
  };

  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  if (lastUser) {
    for (const match of lastUser.content.matchAll(DIRECTIVE_PATTERN)) {
      const [, name, value] = match;
      switch (name) {
        case 'fail_before':
          scenario.failBefore = true;
          break;
        case 'fail_after':
          scenario.failAfter = toNonNegativeInt(value) ?? 0;
          break;
        case 'slow':
          scenario.slowMs = toNonNegativeInt(value) ?? 0;
          break;
        case 'no_usage':
          scenario.noUsage = true;
          break;
        case 'retryable_once':
          scenario.retryableOnce = true;
          break;
        case 'overrun':
          scenario.overrunTokens = toNonNegativeInt(value) ?? 0;
          break;
        default:
          break;
      }
    }
  }

  return {
    scenario,
    messages: messages.map((m) => ({
      ...m,
      content: stripDirectives(m.content),
    })),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait `ms`, or less: resolves as soon as `signal` aborts (never rejects).
 * The timer and the listener are both cleaned up either way.
 */
export function abortableSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** What a stream looked like when the mock noticed its signal was aborted. */
export interface MockAbortObservation {
  model: string;
  /** Content chunks already yielded when the abort was observed. */
  chunksYielded: number;
  /** Completion tokens the request would have produced without the abort. */
  completionTokensPlanned: number;
  observedAt: Date;
}

/** Keep only the most recent observations so a long-lived app cannot leak. */
const MAX_ABORT_OBSERVATIONS = 100;

/**
 * Deterministic, free, offline provider for tests and demos.
 *
 * - Never makes a network call; the apiKey argument is ignored.
 * - Models: any `mock-*` name (e.g. mock-small, mock-large).
 * - Behaviour is driven by `[[mock:...]]` directives in the last user message.
 *   See README "Mock provider" for the list.
 *
 * Registered only when MOCK_PROVIDER_ENABLED=true (never in production).
 */
export class MockAdapter implements IProviderAdapter {
  readonly name = 'mock';

  /**
   * Request objects that have already failed once under `retryable_once`.
   * GatewayService.callWithRetry reuses the same GatewayRequest object for
   * its retry, so the second call on that object succeeds.
   */
  private readonly failedOnce = new WeakSet<GatewayRequest>();

  /**
   * Streams that stopped because their AbortSignal fired, newest last.
   * Lets tests prove a client disconnect reached the provider call.
   */
  readonly abortObservations: MockAbortObservation[] = [];

  async complete(
    request: GatewayRequest,
    _apiKey: string,
  ): Promise<GatewayResponse> {
    const { scenario, messages } = parseMockRequest(request.messages);

    if (scenario.failBefore || scenario.failAfter !== undefined) {
      throw this.unavailable(false);
    }
    if (scenario.retryableOnce && !this.failedOnce.has(request)) {
      this.failedOnce.add(request);
      throw this.unavailable(true);
    }
    if (scenario.slowMs) {
      await sleep(scenario.slowMs);
    }

    const promptTokens = this.estimateTokens(messages);
    const completionTokens = this.completionTokens(request, scenario);

    return {
      content: this.tokenWords(completionTokens).join(' '),
      model: request.model,
      provider: this.name,
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      finishReason: request.maxTokens !== undefined ? 'length' : 'stop',
    };
  }

  async *completeStream(
    request: GatewayRequest,
    _apiKey: string,
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    const { scenario, messages } = parseMockRequest(request.messages);

    if (scenario.failBefore) {
      throw this.unavailable(false);
    }

    const promptTokens = this.estimateTokens(messages);
    const completionTokens = this.completionTokens(request, scenario);
    const words = this.tokenWords(completionTokens);
    let yielded = 0;

    try {
      for (let i = 0; i < words.length; i++) {
        if (signal?.aborted) return;
        if (scenario.failAfter !== undefined && i >= scenario.failAfter) {
          throw this.unavailable(false);
        }
        if (scenario.slowMs && i > 0) {
          await abortableSleep(scenario.slowMs, signal);
          if (signal?.aborted) return;
        }
        yield { content: `${words[i]} `, index: i, done: false };
        yielded++;
      }

      if (signal?.aborted) return;
      if (scenario.failAfter !== undefined) {
        // fail_after=N with N >= completion length: fail after the last chunk.
        throw this.unavailable(false);
      }

      yield {
        content: '',
        index: words.length,
        done: true,
        ...(!scenario.noUsage && {
          usage: { promptTokens, completionTokens },
        }),
      };
    } finally {
      // Runs whether the loop saw the abort itself or the consumer called
      // return() on the iterator after aborting.
      if (signal?.aborted) {
        this.recordAbort({
          model: request.model,
          chunksYielded: yielded,
          completionTokensPlanned: completionTokens,
          observedAt: new Date(),
        });
      }
    }
  }

  /** ceil(total chars of all message contents / 4), directives stripped. */
  estimateTokens(messages: Message[]): number {
    const chars = messages.reduce(
      (sum, m) => sum + stripDirectives(m.content).length,
      0,
    );
    return Math.ceil(chars / 4);
  }

  mapError(error: unknown): GatewayError {
    if (isGatewayError(error)) {
      return { ...error, provider: this.name };
    }
    return {
      code: 'unknown',
      message: error instanceof Error ? error.message : 'Unknown error',
      provider: this.name,
      retryable: false,
      statusCode: 500,
    };
  }

  private recordAbort(observation: MockAbortObservation): void {
    this.abortObservations.push(observation);
    if (this.abortObservations.length > MAX_ABORT_OBSERVATIONS) {
      this.abortObservations.shift();
    }
  }

  private completionTokens(
    request: GatewayRequest,
    scenario: MockScenario,
  ): number {
    return (
      (request.maxTokens ?? MOCK_DEFAULT_COMPLETION_TOKENS) +
      (scenario.overrunTokens ?? 0)
    );
  }

  private tokenWords(count: number): string[] {
    return Array.from({ length: count }, (_, i) => `tok${i + 1}`);
  }

  private unavailable(retryable: boolean): GatewayError {
    return {
      code: 'provider_unavailable',
      message: retryable
        ? 'Mock provider transient failure (retryable_once)'
        : 'Mock provider unavailable (scenario)',
      provider: this.name,
      retryable,
      statusCode: 503,
    };
  }
}
