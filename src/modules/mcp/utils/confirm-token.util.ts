import { createHmac, timingSafeEqual } from 'crypto';

/**
 * set_budget confirm token (docs/plans/mcp.md, "Confirm token").
 *
 *   payloadB64 = base64url(JSON payload)
 *   token      = payloadB64 + "." + base64url(HMAC-SHA256(key = secret (UTF-8), payloadB64))
 *
 * JWT-style: the HMAC is computed over the base64url payload STRING (the
 * token's first segment, as ASCII), so verification never re-serialises the
 * payload. Any malformed segment, bad base64url or signature of the wrong
 * length is confirm_invalid.
 *
 * This file holds the pure parts: signing and verification steps 1-3
 * (signature, expiry, binding to the caller and the proposed value). Step 4
 * (single-use nonce in Redis) and step 5 (compare-and-set in Postgres) are
 * done by SetBudgetService.
 */

export const CONFIRM_TOKEN_VERSION = 1;

export interface ConfirmTokenPayload {
  v: typeof CONFIRM_TOKEN_VERSION;
  tenantId: string;
  apiKeyId: string;
  /** The monthly budget the dry run proposed (null clears it). */
  proposed: number | null;
  /** The monthly budget seen by the dry run; the compare-and-set expects it. */
  previous: number | null;
  /** UUID; makes the token single-use (Redis SET NX). */
  nonce: string;
  /** Expiry, unix seconds. */
  exp: number;
}

export interface ConfirmTokenExpectation {
  tenantId: string;
  apiKeyId: string;
  proposed: number | null;
  /** Current time, unix seconds. */
  nowSeconds: number;
}

export type ConfirmTokenFailureCode = 'confirm_invalid' | 'confirm_expired';

export type ConfirmTokenVerification =
  | { ok: true; payload: ConfirmTokenPayload }
  | {
      ok: false;
      code: ConfirmTokenFailureCode;
      /** Internal reason, for logs and tests only; never sent to the client. */
      reason: ConfirmTokenFailureReason;
    };

export type ConfirmTokenFailureReason =
  | 'malformed'
  | 'bad_signature'
  | 'bad_payload'
  | 'expired'
  | 'tenant_mismatch'
  | 'api_key_mismatch'
  | 'proposed_mismatch';

const SEGMENT = /^[A-Za-z0-9_-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_BYTES = 32;

function hmac(payloadB64: string, secret: string): Buffer {
  return createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(payloadB64, 'ascii')
    .digest();
}

/**
 * Decode one base64url segment, rejecting non-canonical encodings (for
 * example a changed final character that only flips unused padding bits), so
 * any change to the token text is a different token.
 */
function decodeSegment(segment: string): Buffer | null {
  if (!SEGMENT.test(segment)) return null;
  const bytes = Buffer.from(segment, 'base64url');
  return bytes.toString('base64url') === segment ? bytes : null;
}

export function signConfirmToken(
  payload: ConfirmTokenPayload,
  secret: string,
): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  return `${payloadB64}.${hmac(payloadB64, secret).toString('base64url')}`;
}

function isNumberOrNull(value: unknown): value is number | null {
  return (
    value === null || (typeof value === 'number' && Number.isFinite(value))
  );
}

function parsePayload(bytes: Buffer): ConfirmTokenPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const p = parsed as Record<string, unknown>;
  if (
    p['v'] !== CONFIRM_TOKEN_VERSION ||
    typeof p['tenantId'] !== 'string' ||
    typeof p['apiKeyId'] !== 'string' ||
    !isNumberOrNull(p['proposed']) ||
    !isNumberOrNull(p['previous']) ||
    typeof p['nonce'] !== 'string' ||
    !UUID.test(p['nonce']) ||
    typeof p['exp'] !== 'number' ||
    !Number.isInteger(p['exp'])
  ) {
    return null;
  }
  return {
    v: CONFIRM_TOKEN_VERSION,
    tenantId: p['tenantId'],
    apiKeyId: p['apiKeyId'],
    proposed: p['proposed'],
    previous: p['previous'],
    nonce: p['nonce'],
    exp: p['exp'],
  };
}

/**
 * Verification steps 1-3, in the contract's order:
 *   1. signature (timing-safe) → confirm_invalid
 *   2. exp (expired when now >= exp) → confirm_expired
 *   3. tenantId, apiKeyId and proposed must match the caller → confirm_invalid
 */
export function verifyConfirmToken(
  token: string,
  secret: string,
  expected: ConfirmTokenExpectation,
): ConfirmTokenVerification {
  const invalid = (reason: ConfirmTokenFailureReason) =>
    ({ ok: false, code: 'confirm_invalid', reason }) as const;

  // ── 1. Signature ───────────────────────────────────────────────────────
  const parts = token.split('.');
  if (parts.length !== 2) return invalid('malformed');
  const body = decodeSegment(parts[0]);
  const signature = decodeSegment(parts[1]);
  if (!body || !signature) return invalid('malformed');
  if (signature.length !== SHA256_BYTES) return invalid('bad_signature');
  if (!timingSafeEqual(signature, hmac(parts[0], secret))) {
    return invalid('bad_signature');
  }
  const payload = parsePayload(body);
  if (!payload) return invalid('bad_payload');

  // ── 2. Expiry ──────────────────────────────────────────────────────────
  if (expected.nowSeconds >= payload.exp) {
    return { ok: false, code: 'confirm_expired', reason: 'expired' };
  }

  // ── 3. Bound to this caller and this value ─────────────────────────────
  if (payload.tenantId !== expected.tenantId) return invalid('tenant_mismatch');
  if (payload.apiKeyId !== expected.apiKeyId) {
    return invalid('api_key_mismatch');
  }
  if (payload.proposed !== expected.proposed) {
    return invalid('proposed_mismatch');
  }

  return { ok: true, payload };
}
