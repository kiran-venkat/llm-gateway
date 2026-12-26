import { McpToolError } from '../mcp-errors';
import { isCalendarDate, resolveDateRange } from './date-range.util';

const NOW = new Date('2026-12-26T23:30:00.000Z');

function code(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return err instanceof McpToolError ? err.code : 'other';
  }
}

describe('resolveDateRange', () => {
  it('defaults to today-29 .. today (UTC)', () => {
    expect(resolveDateRange(undefined, undefined, NOW)).toEqual({
      from: '2026-11-27',
      to: '2026-12-26',
    });
  });

  it('uses the UTC day, not the local one', () => {
    expect(
      resolveDateRange(
        undefined,
        undefined,
        new Date('2027-01-01T00:10:00.000Z'),
      ).to,
    ).toBe('2027-01-01');
  });

  it('only to: the 30 days ending on to; only from: from .. today', () => {
    expect(resolveDateRange(undefined, '2026-03-01', NOW)).toEqual({
      from: '2026-01-31',
      to: '2026-03-01',
    });
    expect(resolveDateRange('2026-12-01', undefined, NOW)).toEqual({
      from: '2026-12-01',
      to: '2026-12-26',
    });
  });

  it('allows a single day and 92 inclusive days; rejects 93', () => {
    expect(resolveDateRange('2026-12-26', '2026-12-26', NOW).from).toBe(
      '2026-12-26',
    );
    expect(resolveDateRange('2026-01-01', '2026-04-02', NOW)).toEqual({
      from: '2026-01-01',
      to: '2026-04-02',
    });
    expect(code(() => resolveDateRange('2026-01-01', '2026-04-03', NOW))).toBe(
      'invalid_input',
    );
  });

  it('rejects from > to, including from in the future with no to', () => {
    expect(code(() => resolveDateRange('2026-02-02', '2026-02-01', NOW))).toBe(
      'invalid_input',
    );
    expect(code(() => resolveDateRange('2027-01-05', undefined, NOW))).toBe(
      'invalid_input',
    );
  });

  it('rejects impossible dates', () => {
    expect(code(() => resolveDateRange('2026-02-30', undefined, NOW))).toBe(
      'invalid_input',
    );
  });
});

describe('isCalendarDate', () => {
  it.each([
    ['2026-02-28', true],
    ['2028-02-29', true],
    ['2026-02-29', false],
    ['2026-02-30', false],
    ['2026-13-01', false],
    ['2026-1-5', false],
    ['2026-01-05T00:00:00Z', false],
    ['20260105', false],
  ])('%s → %s', (value, expected) => {
    expect(isCalendarDate(value)).toBe(expected);
  });
});
