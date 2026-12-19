import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';

/** Longest client X-Request-Id we store (requests/usage_events columns). */
export const CLIENT_REQUEST_ID_MAX_LENGTH = 128;

/**
 * Stamps two ids on every inbound request, before any guard runs:
 *
 *   - req.requestId / X-Request-Id: the caller's X-Request-Id if they sent
 *     one (honoured and echoed back unchanged, so clients can correlate
 *     their traces with our logs), else a fresh UUID.
 *   - req.usageEventId / X-Usage-Event-Id: always a fresh server UUID. It is
 *     the primary key of the request's `requests` row and `usage_events`
 *     row, and the billing idempotency key. Never taken from the client.
 *
 * req.clientRequestId is the caller's X-Request-Id (cut to 128 chars) or
 * undefined. It is stored for lookups and trusted for nothing.
 */
@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const inbound = req.headers['x-request-id'];
    const clientRequestId =
      typeof inbound === 'string' && inbound.length > 0 ? inbound : undefined;
    const requestId = clientRequestId ?? randomUUID();
    const usageEventId = randomUUID();

    req.requestId = requestId;
    req.clientRequestId = clientRequestId?.slice(
      0,
      CLIENT_REQUEST_ID_MAX_LENGTH,
    );
    req.usageEventId = usageEventId;
    // Set on response immediately — survives AuthGuard throws, SSE flush, etc.
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Usage-Event-Id', usageEventId);

    next();
  }
}
