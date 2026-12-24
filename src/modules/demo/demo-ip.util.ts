import { createHmac } from 'crypto';
import { Request } from 'express';

/**
 * HMAC-SHA256 of the client IP keyed with DEMO_IP_SALT, hex. Only this hash
 * is stored (demo_sessions.ip_hash), never the address itself.
 */
export function hashIp(ip: string, salt: string): string {
  return createHmac('sha256', salt).update(ip, 'utf8').digest('hex');
}

/** req.ip honours TRUST_PROXY_HOPS (main.ts); falls back to the socket. */
export function clientIp(req: Request): string {
  return req.ip ?? req.socket?.remoteAddress ?? 'unknown';
}

/** 00:00 UTC of the day containing `now`: the daily caps reset here. */
export function utcDayStart(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

/** Whole seconds until the next 00:00 UTC (at least 1), for Retry-After. */
export function secondsUntilNextUtcDay(now: Date): number {
  const next = utcDayStart(now).getTime() + 86_400_000;
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}
