import { Prisma } from '@prisma/client';
import {
  contentionReason,
  insufficientBalanceDetail,
} from './ledger-db-errors';
import { ledgerRequestHash } from './ledger-request-hash';
import { PostEntryInput } from './ledger.types';

function rawFailure(code: string, message: string): Error {
  return new Prisma.PrismaClientKnownRequestError(
    `Raw query failed. Code: \`${code}\`. Message: \`${message}\``,
    { code: 'P2010', clientVersion: 'test', meta: { code, message } },
  );
}

describe('ledger DB error classification', () => {
  it('parses the posting trigger’s min_balance violation', () => {
    const err = rawFailure(
      '23514',
      'ERROR: insufficient balance: account=6bdd5378-3ba4-4dde-854a-855f7b77f343 code=customer_available balance=3 change=-5 min_balance=0',
    );
    expect(insufficientBalanceDetail(err)).toEqual({
      accountId: '6bdd5378-3ba4-4dde-854a-855f7b77f343',
      code: 'customer_available',
      balance: 3n,
      change: -5n,
      minBalance: 0n,
    });
  });

  it('recognises the bare CHECK by constraint name (no details)', () => {
    const err = rawFailure(
      '23514',
      'new row for relation "ledger_accounts" violates check constraint "ledger_accounts_min_balance_check"',
    );
    expect(insufficientBalanceDetail(err)).toEqual({
      accountId: null,
      code: null,
      balance: null,
      change: null,
      minBalance: null,
    });
  });

  it('ignores other check violations and other errors', () => {
    expect(
      insufficientBalanceDetail(
        rawFailure(
          '23514',
          'violates check constraint "ledger_postings_amount_check"',
        ),
      ),
    ).toBeNull();
    expect(insufficientBalanceDetail(new Error('boom'))).toBeNull();
  });

  it.each([
    [rawFailure('40P01', 'deadlock detected'), 'deadlock'],
    [
      rawFailure('40001', 'could not serialize access'),
      'serialization_failure',
    ],
    [
      new Prisma.PrismaClientKnownRequestError('conflict', {
        code: 'P2034',
        clientVersion: 'test',
      }),
      'deadlock',
    ],
    [
      new Prisma.PrismaClientKnownRequestError('timeout', {
        code: 'P2028',
        clientVersion: 'test',
      }),
      'transaction_timeout',
    ],
    [new Error('ERROR: deadlock detected'), 'deadlock'],
  ])('contentionReason(%p) = %p', (err, reason) => {
    expect(contentionReason(err)).toBe(reason);
  });

  it('contentionReason is null for anything else', () => {
    expect(contentionReason(rawFailure('23514', 'x'))).toBeNull();
    expect(contentionReason(new Error('x'))).toBeNull();
  });
});

describe('ledgerRequestHash', () => {
  const base: PostEntryInput = {
    tenantId: 't1',
    kind: 'grant',
    idempotencyKey: 'grant:k',
    postings: [
      { code: 'grants', amount: 5n },
      { code: 'customer_available', amount: -5n },
    ],
  };

  it('is a 64-char hex digest, independent of posting order and key', () => {
    const h = ledgerRequestHash(base);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(
      ledgerRequestHash({
        ...base,
        idempotencyKey: 'other',
        postings: [...base.postings].reverse(),
      }),
    ).toBe(h);
  });

  it.each<[string, Partial<PostEntryInput>]>([
    [
      'amount',
      {
        postings: [
          { code: 'grants', amount: 6n },
          { code: 'customer_available', amount: -6n },
        ],
      },
    ],
    ['tenant', { tenantId: 't2' }],
    ['kind', { kind: 'adjustment' }],
    ['memo', { memo: 'x' }],
    ['reference', { reference: { type: 'usage_event', id: 'e1' } }],
    ['effectiveAt', { effectiveAt: new Date(0) }],
    ['reversesEntryId', { reversesEntryId: 'e0' }],
  ])('changes with %s', (_label, change) => {
    expect(ledgerRequestHash({ ...base, ...change })).not.toBe(
      ledgerRequestHash(base),
    );
  });
});
