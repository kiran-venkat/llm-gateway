import {
  AUDIT_STRING_MAX_CHARS,
  DEPTH_MARKER,
  redactArgs,
  truncateString,
} from './redact.util';

describe('redactArgs', () => {
  it('replaces confirmToken with [redacted], at any depth, without mutating the input', () => {
    const args = {
      monthlyBudgetUsd: 5,
      confirmToken: 'abc.def',
      nested: { confirmToken: 'x' },
    };
    expect(redactArgs(args)).toEqual({
      monthlyBudgetUsd: 5,
      confirmToken: '[redacted]',
      nested: { confirmToken: '[redacted]' },
    });
    expect(args.confirmToken).toBe('abc.def');
  });

  it('redacts even a non-string confirmToken', () => {
    expect(redactArgs({ confirmToken: { a: 1 } })).toEqual({
      confirmToken: '[redacted]',
    });
  });

  it('truncates strings (and keys) to 256 characters, in arrays too', () => {
    const long = 'x'.repeat(300);
    const out = redactArgs({ a: long, list: [long], [long]: 1 }) as Record<
      string,
      unknown
    >;
    expect(out['a']).toBe('x'.repeat(AUDIT_STRING_MAX_CHARS));
    expect(out['list']).toEqual(['x'.repeat(256)]);
    expect(Object.keys(out)).toContain('x'.repeat(256));
  });

  it('keeps numbers, booleans and null; stores {} for missing args', () => {
    expect(redactArgs({ n: 1.5, b: false, z: null })).toEqual({
      n: 1.5,
      b: false,
      z: null,
    });
    expect(redactArgs(undefined)).toEqual({});
    expect(redactArgs(null)).toEqual({});
  });

  it('wraps a non-object top level', () => {
    expect(redactArgs('x')).toEqual({ value: 'x' });
    expect(redactArgs([1])).toEqual({ value: [1] });
  });

  it('cuts very deep nesting', () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 12; i += 1) deep = { d: deep };
    expect(JSON.stringify(redactArgs(deep))).toContain(DEPTH_MARKER);
  });
});

describe('truncateString', () => {
  it('counts code points and never splits a surrogate pair', () => {
    const emoji = '😀'.repeat(300);
    const out = truncateString(emoji);
    expect(Array.from(out)).toHaveLength(256);
    expect(out).toBe('😀'.repeat(256));
  });

  it('replaces characters Postgres jsonb rejects (NUL, lone surrogates)', () => {
    expect(truncateString('a\u0000b')).toBe('a\uFFFDb');
    expect(truncateString('a\uD83Db')).toBe('a\uFFFDb');
    expect(truncateString('a\uDE00b')).toBe('a\uFFFDb');
    expect(truncateString('ok 😀')).toBe('ok 😀');
  });
});
