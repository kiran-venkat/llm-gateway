import { Prisma } from '@prisma/client';

/** Strings in audited args are cut to this many characters (code points). */
export const AUDIT_STRING_MAX_CHARS = 256;

/** Keys whose value is never stored, at any depth. */
export const REDACTED_KEYS: ReadonlySet<string> = new Set(['confirmToken']);
export const REDACTED_VALUE = '[redacted]';

/** Nesting below this depth is replaced with a marker (args are tiny objects). */
export const AUDIT_MAX_DEPTH = 8;
export const DEPTH_MARKER = '[truncated: too deep]';

/**
 * Postgres jsonb rejects the NUL character (\u0000) and unpaired surrogates,
 * so a hostile argument could otherwise make the audit insert, and therefore
 * the call, fail. Both are replaced with U+FFFD in the stored copy only.
 */
function sanitize(value: string): string {
  return value
    .replace(/\u0000/g, '\uFFFD')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '\uFFFD')
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

/** Truncate to AUDIT_STRING_MAX_CHARS code points (never splits a surrogate pair). */
export function truncateString(value: string): string {
  const clean = sanitize(value);
  // Fast path: a string of <= max UTF-16 units has <= max code points.
  if (clean.length <= AUDIT_STRING_MAX_CHARS) return clean;
  const chars = Array.from(clean);
  return chars.length <= AUDIT_STRING_MAX_CHARS
    ? clean
    : chars.slice(0, AUDIT_STRING_MAX_CHARS).join('');
}

function redactValue(
  value: unknown,
  depth: number,
): Prisma.InputJsonValue | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return truncateString(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'object') return null;
  if (depth >= AUDIT_MAX_DEPTH) return DEPTH_MARKER;

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  const out: Record<string, Prisma.InputJsonValue | null> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out[truncateString(key)] = REDACTED_KEYS.has(key)
      ? REDACTED_VALUE
      : redactValue(child, depth + 1);
  }
  return out;
}

/**
 * The audited copy of a tool call's arguments: `confirmToken` replaced with
 * "[redacted]" (at any depth), every string (and key) cut to 256 characters.
 * Missing arguments are stored as {}. The caller's object is not modified.
 */
export function redactArgs(args: unknown): Prisma.InputJsonValue {
  const redacted = redactValue(args ?? {}, 0);
  // A non-object top level (impossible over MCP, which requires an object)
  // is wrapped so the column always holds a JSON object.
  if (
    redacted === null ||
    typeof redacted !== 'object' ||
    Array.isArray(redacted)
  ) {
    return { value: redacted };
  }
  return redacted;
}
