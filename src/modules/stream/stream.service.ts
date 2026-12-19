import { Injectable, Logger } from '@nestjs/common';
import { Response } from 'express';
import {
  StreamChunk,
  StreamChunkUsage,
} from '../../common/dto/stream-chunk.dto';

export type StreamOutcomeKind =
  | 'success'
  | 'error_before_output'
  | 'error_midstream'
  | 'client_disconnected';

export type UsageSource = 'provider' | 'estimated';

/**
 * How a proxied stream ended. Produced for every stream, including failed
 * and abandoned ones, so the caller can meter all of them.
 */
export interface StreamOutcome {
  outcome: StreamOutcomeKind;
  /**
   * Always set. Provider-reported when a chunk carried `usage`; otherwise
   * estimated (prompt = caller's estimate, completion = ceil(chars / 4) of
   * the content actually delivered).
   */
  usage: StreamChunkUsage;
  usageSource: UsageSource;
  /** Content delivered to the client (or pulled, for client_disconnected). */
  content: string;
  chunkCount: number;
  firstChunkMs: number;
  totalMs: number;
  /** The provider error, for error_before_output and error_midstream. */
  error?: unknown;
}

export interface ProxyOptions {
  chunks: AsyncIterable<StreamChunk>;
  response: Response;
  requestId: string;
  /**
   * Aborted when the client disconnects. Its signal must be the one passed
   * to the adapter's completeStream() so the provider call stops too.
   * When omitted, StreamService still stops iterating on disconnect.
   */
  abortController?: AbortController;
  /** Prompt-token estimate used when the provider reports no usage. */
  estimatedPromptTokens?: number;
  /**
   * Called exactly once per stream, for every outcome. For success, midway
   * errors and disconnects it runs after the response is finished; for
   * error_before_output it runs just before proxy() rethrows.
   */
  onComplete: (outcome: StreamOutcome) => void;
}

/** ceil(chars / 4): the repo-wide cheap token estimate. */
export function estimateCompletionTokens(content: string): number {
  return Math.ceil(content.length / 4);
}

type NextResult =
  | { kind: 'chunk'; result: IteratorResult<StreamChunk> }
  | { kind: 'aborted' };

@Injectable()
export class StreamService {
  private readonly logger = new Logger(StreamService.name);

  /**
   * Proxy an AsyncIterable<StreamChunk> to a client via SSE.
   *
   * - Pulls the first chunk BEFORE setting and flushing SSE headers. If the
   *   provider fails before any output, nothing has been sent, so proxy()
   *   rethrows and the controller returns a real HTTP error status.
   * - Once headers are out, a provider error becomes `{"error":true}` +
   *   `[DONE]` in-band (the status line is already on the wire).
   * - If the client disconnects, aborts the AbortController (stopping the
   *   provider call), stops iterating, closes the iterator and writes
   *   nothing more.
   * - Calls onComplete after response.end() so the client is never blocked
   *   by downstream bookkeeping (BullMQ enqueue, etc.).
   */
  async proxy(options: ProxyOptions): Promise<void> {
    const { chunks, response, requestId, onComplete } = options;
    const abortController = options.abortController ?? new AbortController();
    const estimatedPromptTokens = options.estimatedPromptTokens ?? 0;
    const startMs = Date.now();
    let firstChunkMs: number | null = null;
    let chunkCount = 0;
    let headersFlushed = false;
    let disconnected = false;
    let providerUsage: StreamChunkUsage | undefined;
    let streamError: unknown;
    let erroredMidstream = false;
    const contentParts: string[] = [];

    const onClose = (): void => {
      if (response.writableEnded) return; // normal end, not a disconnect
      disconnected = true;
      abortController.abort();
    };
    response.on('close', onClose);

    // Resolves when the abort fires, so a provider that ignores the signal
    // cannot keep us waiting on its next chunk after the client has gone.
    const aborted = new Promise<NextResult>((resolve) => {
      if (abortController.signal.aborted) resolve({ kind: 'aborted' });
      abortController.signal.addEventListener(
        'abort',
        () => resolve({ kind: 'aborted' }),
        { once: true },
      );
    });

    const iterator = chunks[Symbol.asyncIterator]();
    const next = (): Promise<NextResult> => {
      const pending = iterator.next();
      // If the abort wins the race, a later rejection must not go unhandled.
      pending.catch(() => undefined);
      return Promise.race([
        pending.then((result): NextResult => ({ kind: 'chunk', result })),
        aborted,
      ]);
    };

    const canWrite = (): boolean =>
      !disconnected && !response.writableEnded && !response.destroyed;

    const flushHeaders = (): void => {
      response.setHeader('Content-Type', 'text/event-stream');
      response.setHeader('Cache-Control', 'no-cache');
      response.setHeader('Connection', 'keep-alive');
      response.flushHeaders();
      headersFlushed = true;
    };

    const buildOutcome = (
      outcome: StreamOutcomeKind,
      error?: unknown,
    ): StreamOutcome => {
      const content = contentParts.join('');
      const usageSource: UsageSource = providerUsage ? 'provider' : 'estimated';
      return {
        outcome,
        usage: providerUsage ?? {
          promptTokens: estimatedPromptTokens,
          completionTokens: estimateCompletionTokens(content),
        },
        usageSource,
        content,
        chunkCount,
        firstChunkMs: firstChunkMs ?? 0,
        totalMs: Date.now() - startMs,
        ...(error !== undefined && { error }),
      };
    };

    try {
      for (;;) {
        const step = await next();
        if (step.kind === 'aborted' || disconnected) break;
        const { result } = step;
        if (result.done) break;
        const chunk = result.value;
        if (chunk.usage) providerUsage = chunk.usage;
        if (chunk.done) break;

        if (firstChunkMs === null) {
          firstChunkMs = Date.now() - startMs;
        }
        if (!headersFlushed) flushHeaders();

        contentParts.push(chunk.content);
        chunkCount++;

        if (!canWrite()) break;
        response.write(
          `data: ${JSON.stringify({
            id: requestId,
            choices: [
              { delta: { content: chunk.content }, index: chunk.index },
            ],
          })}\n\n`,
        );
      }
    } catch (err: unknown) {
      if (!disconnected) {
        streamError = err;
        erroredMidstream = headersFlushed;
      }
    } finally {
      response.off('close', onClose);
    }

    if (disconnected) {
      // Close the provider stream. Not awaited: an adapter that ignores the
      // signal may only settle its pending next() later, and return() queues
      // behind it. The abort above already told it to stop.
      void Promise.resolve()
        .then(() => iterator.return?.())
        .catch(() => undefined);
      this.logger.log(`Client disconnected during stream ${requestId}`);
      onComplete(buildOutcome('client_disconnected'));
      return;
    }

    // We may have stopped at a done chunk before the generator finished; close
    // it so its finally blocks run (a for-await break would do the same).
    try {
      await iterator.return?.();
    } catch {
      // A failing cleanup must not change the outcome.
    }

    if (streamError !== undefined && !erroredMidstream) {
      // Nothing was sent: no headers, no bytes. Let the controller's error
      // handling produce a real HTTP status.
      onComplete(buildOutcome('error_before_output', streamError));
      throw streamError;
    }

    if (!headersFlushed) flushHeaders(); // empty but successful stream

    if (erroredMidstream) {
      // SSE error strategy: once 200 OK + headers are flushed, the HTTP status
      // cannot change. A mid-stream error is signalled as a structured
      // `{ error: true }` SSE event followed by [DONE].
      this.logger.error(`Stream error for request ${requestId}`, streamError);
      if (canWrite()) {
        response.write(`data: ${JSON.stringify({ error: true })}\n\n`);
      }
    }

    if (canWrite()) {
      response.write('data: [DONE]\n\n');
      response.end();
    }

    // onComplete fires after the client has their last byte
    onComplete(
      erroredMidstream
        ? buildOutcome('error_midstream', streamError)
        : buildOutcome('success'),
    );
  }
}
