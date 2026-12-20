import { BadRequestException } from '@nestjs/common';

/**
 * Opaque keyset cursor for GET /api/v1/billing/ledger: base64url of
 * {"p": posted_at in epoch microseconds, "i": entry id}. Microseconds (a
 * decimal string), not a JS Date, because Postgres keeps µs and a cursor
 * rounded to ms would skip or repeat entries.
 */
export interface LedgerCursor {
  postedAtUs: string;
  id: string;
}

const US_PATTERN = /^\d{1,20}$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeLedgerCursor(cursor: LedgerCursor): string {
  return Buffer.from(
    JSON.stringify({ p: cursor.postedAtUs, i: cursor.id }),
    'utf8',
  ).toString('base64url');
}

/** Throws 400 `invalid_cursor` for anything encodeLedgerCursor did not make. */
export function decodeLedgerCursor(value: string): LedgerCursor {
  const invalid = (): never => {
    throw new BadRequestException({
      error: 'invalid_cursor',
      message: 'cursor is not a valid ledger cursor',
    });
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return invalid();
  }
  if (typeof parsed !== 'object' || parsed === null) return invalid();
  const { p, i } = parsed as { p?: unknown; i?: unknown };
  if (typeof p !== 'string' || !US_PATTERN.test(p)) return invalid();
  if (typeof i !== 'string' || !UUID_PATTERN.test(i)) return invalid();
  return { postedAtUs: p, id: i };
}
