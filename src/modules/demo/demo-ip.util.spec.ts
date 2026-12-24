import { hashIp, secondsUntilNextUtcDay, utcDayStart } from './demo-ip.util';

describe('demo-ip.util', () => {
  describe('hashIp', () => {
    it('is a deterministic 64-char hex digest', () => {
      const a = hashIp('203.0.113.7', 'salt-one-0123456789');
      expect(a).toMatch(/^[0-9a-f]{64}$/);
      expect(hashIp('203.0.113.7', 'salt-one-0123456789')).toBe(a);
    });

    it('depends on the salt and the IP, and never contains the IP', () => {
      const a = hashIp('203.0.113.7', 'salt-one-0123456789');
      expect(hashIp('203.0.113.7', 'salt-two-0123456789')).not.toBe(a);
      expect(hashIp('203.0.113.8', 'salt-one-0123456789')).not.toBe(a);
      expect(a).not.toContain('203');
    });
  });

  it('utcDayStart returns 00:00 UTC of the same UTC day', () => {
    expect(
      utcDayStart(new Date('2026-12-24T23:59:59.999Z')).toISOString(),
    ).toBe('2026-12-24T00:00:00.000Z');
    expect(
      utcDayStart(new Date('2026-12-25T00:00:00.000Z')).toISOString(),
    ).toBe('2026-12-25T00:00:00.000Z');
  });

  it('secondsUntilNextUtcDay counts to the next midnight, at least 1', () => {
    expect(secondsUntilNextUtcDay(new Date('2026-12-24T23:00:00Z'))).toBe(3600);
    expect(secondsUntilNextUtcDay(new Date('2026-12-24T00:00:00Z'))).toBe(
      86_400,
    );
    expect(secondsUntilNextUtcDay(new Date('2026-12-24T23:59:59.999Z'))).toBe(
      1,
    );
  });
});
