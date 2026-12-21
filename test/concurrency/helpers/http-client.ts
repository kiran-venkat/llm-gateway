import * as http from 'http';

export interface FireOptions {
  agent: http.Agent;
  port: number;
  path: string;
  apiKey: string;
  body: Record<string, unknown>;
  /** Destroy the socket as soon as the first body chunk of a 200 arrives. */
  abortAfterFirstChunk?: boolean;
  /** Called once when the first body chunk of a 200 arrives. */
  onFirstChunk?: () => void;
}

export interface FireResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** Body text received (partial when aborted or reset). */
  body: string;
  /** The client destroyed the request after the first chunk. */
  aborted: boolean;
  /** A 200 whose first body chunk arrived. */
  started: boolean;
  /** Socket error (e.g. ECONNRESET when the server died); status may be 0. */
  error?: string;
  durationMs: number;
}

/**
 * One POST over a shared keep-alive agent. Never rejects: transport errors
 * come back in `error`, so 1,000 of these can be awaited with Promise.all.
 */
export function fire(options: FireOptions): Promise<FireResult> {
  const started = Date.now();
  const payload = JSON.stringify(options.body);
  return new Promise((resolve) => {
    let settled = false;
    const result: FireResult = {
      status: 0,
      headers: {},
      body: '',
      aborted: false,
      started: false,
      durationMs: 0,
    };
    const done = (error?: string): void => {
      if (settled) return;
      settled = true;
      result.durationMs = Date.now() - started;
      if (error !== undefined) result.error = error;
      resolve(result);
    };
    const req = http.request(
      {
        agent: options.agent,
        host: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Authorization: `Bearer ${options.apiKey}`,
        },
      },
      (res) => {
        result.status = res.statusCode ?? 0;
        result.headers = res.headers;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          result.body += chunk;
          if (!result.started && result.status === 200) {
            result.started = true;
            options.onFirstChunk?.();
            if (options.abortAfterFirstChunk) {
              result.aborted = true;
              req.destroy();
              done();
            }
          }
        });
        res.on('end', () => done());
        res.on('error', (err) => done(err.message));
        res.on('aborted', () => done('response aborted'));
      },
    );
    req.on('error', (err) => done(err.message));
    req.end(payload);
  });
}

/** The X-Usage-Event-Id header of a response, if present. */
export function usageEventIdOf(r: FireResult): string | undefined {
  const id = r.headers['x-usage-event-id'];
  return typeof id === 'string' ? id : undefined;
}

/** A free TCP port on 127.0.0.1 (listen(0), read it, close). */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}
