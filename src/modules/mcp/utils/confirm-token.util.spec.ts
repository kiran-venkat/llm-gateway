import { createHmac } from 'crypto';
import {
  ConfirmTokenPayload,
  signConfirmToken,
  verifyConfirmToken,
} from './confirm-token.util';

const SECRET = 's'.repeat(40);
const NOW = 1_800_000_000;
const PAYLOAD: ConfirmTokenPayload = {
  v: 1,
  tenantId: 'tenant-1',
  apiKeyId: 'key-1',
  proposed: 50,
  previous: 10.5,
  nonce: '6f1c1f3e-2b7a-4c8e-9d2a-1b3c4d5e6f70',
  exp: NOW + 300,
};
const EXPECT = {
  tenantId: 'tenant-1',
  apiKeyId: 'key-1',
  proposed: 50,
  nowSeconds: NOW,
};

const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64url');
/** Sign an arbitrary payload string exactly as the contract says. */
function rawToken(payloadJson: string, secret = SECRET): string {
  const p = b64(payloadJson);
  return `${p}.${createHmac('sha256', Buffer.from(secret, 'utf8')).update(p).digest('base64url')}`;
}

describe('confirm token', () => {
  it('round-trips and is HMAC-SHA256 over the base64url payload string (JWT-style)', () => {
    const token = signConfirmToken(PAYLOAD, SECRET);
    const [p, sig] = token.split('.');
    expect(JSON.parse(Buffer.from(p, 'base64url').toString('utf8'))).toEqual(
      PAYLOAD,
    );
    expect(sig).toBe(
      createHmac('sha256', SECRET).update(p).digest('base64url'),
    );
    expect(verifyConfirmToken(token, SECRET, EXPECT)).toEqual({
      ok: true,
      payload: PAYLOAD,
    });
  });

  it('accepts a token signed by another implementation with different key order', () => {
    const json = JSON.stringify({
      exp: PAYLOAD.exp,
      nonce: PAYLOAD.nonce,
      previous: 10.5,
      proposed: 50,
      apiKeyId: 'key-1',
      tenantId: 'tenant-1',
      v: 1,
    });
    expect(verifyConfirmToken(rawToken(json), SECRET, EXPECT)).toMatchObject({
      ok: true,
    });
  });

  describe('step 1: signature → confirm_invalid', () => {
    const good = signConfirmToken(PAYLOAD, SECRET);
    const [p, sig] = good.split('.');
    const cases: Array<[string, string, string]> = [
      ['empty', '', 'malformed'],
      ['one segment', p, 'malformed'],
      ['three segments', `${good}.x`, 'malformed'],
      ['empty signature', `${p}.`, 'malformed'],
      ['non-base64url characters', `${p}.${sig.slice(0, -1)}+`, 'malformed'],
      ['padding', `${p}.${sig}=`, 'malformed'],
      [
        'non-canonical final character',
        `${p}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`,
        'bad_signature',
      ],
      ['short signature', `${p}.${sig.slice(0, 20)}`, 'bad_signature'],
      ['long signature', `${p}.${b64(Buffer.alloc(40))}`, 'bad_signature'],
      [
        'tampered payload',
        `${b64(JSON.stringify({ ...PAYLOAD, proposed: 5000 }))}.${sig}`,
        'bad_signature',
      ],
      [
        'other secret',
        signConfirmToken(PAYLOAD, 'o'.repeat(40)),
        'bad_signature',
      ],
      ['signed garbage payload', rawToken('not json'), 'bad_payload'],
      [
        'signed wrong version',
        rawToken(JSON.stringify({ ...PAYLOAD, v: 2 })),
        'bad_payload',
      ],
      [
        'signed bad nonce',
        rawToken(JSON.stringify({ ...PAYLOAD, nonce: 'x:y' })),
        'bad_payload',
      ],
      [
        'signed non-integer exp',
        rawToken(JSON.stringify({ ...PAYLOAD, exp: 'soon' })),
        'bad_payload',
      ],
      [
        'signed string proposed',
        rawToken(JSON.stringify({ ...PAYLOAD, proposed: '50' })),
        'bad_payload',
      ],
      ['signed array', rawToken('[1]'), 'bad_payload'],
    ];
    it.each(cases)('%s', (_name, token, reason) => {
      // A changed final character can decode to the same bytes; it must
      // still be rejected (canonical encoding check) — either reason is fine.
      const out = verifyConfirmToken(token, SECRET, EXPECT);
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.code).toBe('confirm_invalid');
        if (reason !== 'bad_signature' || out.reason !== 'malformed') {
          expect(out.reason).toBe(reason);
        }
      }
    });
  });

  it('step 2: exp → confirm_expired at and after exp (signature checked first)', () => {
    const token = signConfirmToken({ ...PAYLOAD, exp: NOW }, SECRET);
    expect(verifyConfirmToken(token, SECRET, EXPECT)).toEqual({
      ok: false,
      code: 'confirm_expired',
      reason: 'expired',
    });
    expect(
      verifyConfirmToken(token, SECRET, { ...EXPECT, nowSeconds: NOW - 1 }),
    ).toMatchObject({ ok: true });
    // An expired token with a bad signature is invalid, not expired.
    const forged = signConfirmToken(
      { ...PAYLOAD, exp: NOW - 10 },
      'x'.repeat(40),
    );
    expect(verifyConfirmToken(forged, SECRET, EXPECT)).toMatchObject({
      code: 'confirm_invalid',
    });
  });

  it('step 2 runs before step 3: an expired token for another tenant is expired', () => {
    const token = signConfirmToken(
      { ...PAYLOAD, tenantId: 'other', exp: NOW - 1 },
      SECRET,
    );
    expect(verifyConfirmToken(token, SECRET, EXPECT)).toMatchObject({
      code: 'confirm_expired',
    });
  });

  it.each([
    ['tenant_mismatch', { tenantId: 'tenant-2' }],
    ['api_key_mismatch', { apiKeyId: 'key-2' }],
    ['proposed_mismatch', { proposed: 51 }],
    ['proposed_mismatch', { proposed: null }],
  ] as const)('step 3: %s → confirm_invalid', (reason, change) => {
    const out = verifyConfirmToken(signConfirmToken(PAYLOAD, SECRET), SECRET, {
      ...EXPECT,
      ...change,
    });
    expect(out).toEqual({ ok: false, code: 'confirm_invalid', reason });
  });

  it('null proposed matches null', () => {
    const token = signConfirmToken(
      { ...PAYLOAD, proposed: null, previous: null },
      SECRET,
    );
    expect(
      verifyConfirmToken(token, SECRET, { ...EXPECT, proposed: null }),
    ).toMatchObject({ ok: true });
  });
});
