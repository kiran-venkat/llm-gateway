import { McpToolError } from '../mcp-errors';

/** Default range: the last 30 days ending today (UTC), both ends inclusive. */
export const DEFAULT_RANGE_DAYS = 30;
/** Longest range a tool accepts, counted in days with both ends inclusive. */
export const MAX_RANGE_DAYS = 92;

const DAY_MS = 86_400_000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real calendar date written YYYY-MM-DD (2026-02-30 is false). */
export function isCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  return (
    Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value
  );
}

/** The UTC day of `now` as YYYY-MM-DD. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function dayMs(value: string): number {
  return Date.parse(`${value}T00:00:00.000Z`);
}

function addDays(value: string, days: number): string {
  return new Date(dayMs(value) + days * DAY_MS).toISOString().slice(0, 10);
}

export interface DateRange {
  from: string;
  to: string;
}

/**
 * Resolve optional `from` / `to` (YYYY-MM-DD, UTC days, inclusive):
 *   - neither: the 30 days ending today;
 *   - only `to`: the 30 days ending `to`;
 *   - only `from`: `from` to today.
 * `from > to`, or a range longer than 92 days, is `invalid_input`.
 * Inputs are already shape-checked by the tool's zod schema.
 */
export function resolveDateRange(
  from: string | undefined,
  to: string | undefined,
  now: Date = new Date(),
): DateRange {
  const end = to ?? utcDay(now);
  const start = from ?? addDays(end, -(DEFAULT_RANGE_DAYS - 1));
  if (!isCalendarDate(start) || !isCalendarDate(end)) {
    throw new McpToolError('invalid_input', 'Dates must be YYYY-MM-DD.');
  }
  if (start > end) {
    throw new McpToolError(
      'invalid_input',
      `'from' (${start}) must not be after 'to' (${end}).`,
    );
  }
  const days = (dayMs(end) - dayMs(start)) / DAY_MS + 1;
  if (days > MAX_RANGE_DAYS) {
    throw new McpToolError(
      'invalid_input',
      `The range is ${days} days; the maximum is ${MAX_RANGE_DAYS}.`,
    );
  }
  return { from: start, to: end };
}
