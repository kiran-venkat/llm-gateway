import {
  divRoundHalfUp,
  formatCredits,
  formatScaled,
  parseCredits,
  parseDecimal,
  trimDecimal,
  ucrPer1kFromUsd,
} from './credits.util';

describe('credits.util', () => {
  it('parseDecimal is exact', () => {
    expect(parseDecimal('0.0005')).toEqual({ digits: 5n, scale: 4 });
    expect(parseDecimal('12')).toEqual({ digits: 12n, scale: 0 });
    expect(parseDecimal('0.00150000')).toEqual({ digits: 150000n, scale: 8 });
  });

  it.each(['', '-1', '1e-4', '.5', '1.', 'abc'])(
    'parseDecimal rejects %p',
    (value) => {
      expect(() => parseDecimal(value)).toThrow(/plain non-negative decimal/);
    },
  );

  it('parseCredits converts to exact µcr', () => {
    expect(parseCredits('100')).toBe(100_000_000n);
    expect(parseCredits('0.000001')).toBe(1n);
    expect(parseCredits('12.5')).toBe(12_500_000n);
    expect(parseCredits('1.234567')).toBe(1_234_567n);
    expect(parseCredits('0')).toBe(0n);
  });

  it.each(['1.0000001', '-1', '1e3', ''])('parseCredits rejects %p', (v) => {
    expect(() => parseCredits(v)).toThrow();
  });

  it('divRoundHalfUp', () => {
    expect(divRoundHalfUp(5n, 2n)).toBe(3n);
    expect(divRoundHalfUp(4n, 3n)).toBe(1n);
    expect(divRoundHalfUp(0n, 3n)).toBe(0n);
    expect(() => divRoundHalfUp(1n, 0n)).toThrow();
  });

  it('ucrPer1kFromUsd = round(usd / USD_PER_CREDIT × 1e6)', () => {
    expect(ucrPer1kFromUsd('0.0005', '0.001')).toBe(500_000n);
    expect(ucrPer1kFromUsd('0.00150000', '0.001')).toBe(1_500_000n);
    expect(ucrPer1kFromUsd('0.015', '0.001')).toBe(15_000_000n);
    // 0.00000001 / 0.003 × 1e6 = 3.333… → 3
    expect(ucrPer1kFromUsd('0.00000001', '0.003')).toBe(3n);
    // 0.00000005 / 0.0001 × 1e6 = 500
    expect(ucrPer1kFromUsd('0.00000005', '0.0001')).toBe(500n);
    // half up: 0.0000000025 / 0.001 × 1e6 = 2.5 → 3
    expect(ucrPer1kFromUsd('0.0000000025', '0.001')).toBe(3n);
    expect(() => ucrPer1kFromUsd('1', '0')).toThrow(/greater than 0/);
  });

  it('formatCredits gives 6 decimals', () => {
    expect(formatCredits(12_345_678n)).toBe('12.345678');
    expect(formatCredits(1n)).toBe('0.000001');
    expect(formatCredits(0n)).toBe('0.000000');
    expect(formatCredits(-1_500_000n)).toBe('-1.500000');
  });

  it('formatScaled and trimDecimal', () => {
    expect(formatScaled(123n, 0)).toBe('123');
    expect(formatScaled(5n, 3)).toBe('0.005');
    expect(trimDecimal('2000.000000')).toBe('2000');
    expect(trimDecimal('0.500000')).toBe('0.5');
    expect(trimDecimal('7')).toBe('7');
  });
});
