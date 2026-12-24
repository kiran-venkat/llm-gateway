import { Injectable } from '@nestjs/common';
import { AppConfigService } from '../../config/config.service';
import { AppLoggerService } from '../../common/logger/app-logger.service';

export const TURNSTILE_VERIFY_URL =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';
/** Siteverify normally answers in well under a second. */
export const TURNSTILE_TIMEOUT_MS = 5_000;

export interface TurnstileResult {
  success: boolean;
  /** Cloudflare's error-codes, or ours: missing-input-secret, http-<status>, network-error. */
  errorCodes: string[];
  /** True when Cloudflare could not be asked (network, timeout, 5xx). */
  unavailable: boolean;
}

interface SiteverifyResponse {
  success?: boolean;
  'error-codes'?: string[];
}

/**
 * Cloudflare Turnstile server-side check: POST the widget's token and our
 * secret to siteverify. A token is single-use and valid for 300 s. Never
 * throws: any failure is a result with success false.
 */
@Injectable()
export class TurnstileClient {
  private readonly logger = new AppLoggerService(TurnstileClient.name);

  constructor(private readonly config: AppConfigService) {}

  async verify(token: string, remoteIp?: string): Promise<TurnstileResult> {
    const secret = this.config.getDemoConfig().turnstileSecretKey;
    if (!secret) {
      return fail(['missing-input-secret'], true);
    }
    if (!token) {
      return fail(['missing-input-response'], false);
    }

    const body = new URLSearchParams({ secret, response: token });
    if (remoteIp) body.set('remoteip', remoteIp);

    let res: Response;
    try {
      res = await fetch(TURNSTILE_VERIFY_URL, {
        method: 'POST',
        body,
        signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
      });
    } catch (err: unknown) {
      this.logger.warn('Turnstile siteverify unreachable', {
        error: err instanceof Error ? err.message : String(err),
      });
      return fail(['network-error'], true);
    }
    if (!res.ok) {
      return fail([`http-${res.status}`], res.status >= 500);
    }

    let json: SiteverifyResponse;
    try {
      json = (await res.json()) as SiteverifyResponse;
    } catch {
      return fail(['invalid-json'], true);
    }
    const errorCodes = Array.isArray(json['error-codes'])
      ? json['error-codes']
      : [];
    // internal-error is Cloudflare's own failure, not the visitor's.
    const unavailable = errorCodes.includes('internal-error');
    return { success: json.success === true, errorCodes, unavailable };
  }
}

function fail(errorCodes: string[], unavailable: boolean): TurnstileResult {
  return { success: false, errorCodes, unavailable };
}
