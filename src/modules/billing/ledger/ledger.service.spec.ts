import { Prisma } from '@prisma/client';
import { DbClient } from '../db-client';
import {
  IdempotencyConflictError,
  InsufficientCreditsError,
  LedgerContentionError,
  LedgerNotProvisionedError,
  LedgerValidationError,
} from './ledger.errors';
import { LedgerRepository, StoredEntry } from './ledger.repository';
import { ledgerRequestHash } from './ledger-request-hash';
import { LedgerService, validateEntry } from './ledger.service';
import { AccountCode, PostEntryInput } from './ledger.types';

const TENANT = '11111111-1111-4111-8111-111111111111';
// customer_available sorts AFTER customer_reserved by id on purpose.
const IDS: Partial<Record<AccountCode, string>> = {
  customer_available: 'cccccccc-0000-4000-8000-000000000000',
  customer_reserved: 'aaaaaaaa-0000-4000-8000-000000000000',
  grants: 'bbbbbbbb-0000-4000-8000-000000000000',
};

const RESERVE: PostEntryInput = {
  tenantId: TENANT,
  kind: 'reserve',
  idempotencyKey: 'reserve:e1',
  postings: [
    { code: 'customer_available', amount: 5n },
    { code: 'customer_reserved', amount: -5n },
  ],
};

function stored(input: PostEntryInput, hash: string): StoredEntry {
  return {
    id: 'eeeeeeee-0000-4000-8000-000000000000',
    tenantId: input.tenantId,
    kind: input.kind,
    idempotencyKey: input.idempotencyKey,
    referenceType: null,
    referenceId: null,
    effectiveAt: new Date('2026-12-20T00:00:00Z'),
    postedAt: new Date('2026-12-20T00:00:00Z'),
    memo: null,
    reversesEntryId: null,
    requestHash: hash,
  };
}

function rawFailure(code: string, message: string): Error {
  return new Prisma.PrismaClientKnownRequestError(message, {
    code: 'P2010',
    clientVersion: 'test',
    meta: { code, message },
  });
}

describe('LedgerService', () => {
  const tx = {} as DbClient;
  let repo: jest.Mocked<LedgerRepository>;
  let service: LedgerService;

  beforeEach(() => {
    repo = {
      root: {} as DbClient,
      transaction: jest.fn((fn: (db: DbClient) => Promise<unknown>) => fn(tx)),
      ensureTenantLedger: jest.fn().mockResolvedValue(undefined),
      findAccountIds: jest.fn(
        (_db: DbClient, _t: string, codes: AccountCode[]) =>
          Promise.resolve(
            new Map(
              codes
                .filter((c) => IDS[c])
                .map((c) => [c, IDS[c] as string] as const),
            ),
          ),
      ),
      insertEntry: jest.fn(),
      findEntryByKey: jest.fn(),
      insertPostings: jest.fn(
        (
          _db: DbClient,
          _e: string,
          rows: Array<{ accountId: string; amount: bigint }>,
        ) =>
          Promise.resolve(
            rows.map((r, i) => ({
              id: `p${i}`,
              accountId: r.accountId,
              amount: r.amount,
            })),
          ),
      ),
      postingsOf: jest.fn().mockResolvedValue([]),
      spendable: jest.fn().mockResolvedValue(42n),
    } as unknown as jest.Mocked<LedgerRepository>;
    service = new LedgerService(repo);
  });

  it('inserts postings sorted by account id, in its own transaction', async () => {
    repo.insertEntry.mockResolvedValue(
      stored(RESERVE, ledgerRequestHash(RESERVE)),
    );
    const result = await service.post(null, RESERVE);

    expect(repo.transaction).toHaveBeenCalledTimes(1);
    const rows = repo.insertPostings.mock.calls[0][2];
    expect(rows.map((r) => r.accountId)).toEqual([
      IDS.customer_reserved,
      IDS.customer_available,
    ]);
    expect(result.replayed).toBe(false);
    expect(result.postings.map((p) => [p.code, p.amount])).toEqual([
      ['customer_reserved', -5n],
      ['customer_available', 5n],
    ]);
  });

  it('uses the caller’s transaction when given one', async () => {
    repo.insertEntry.mockResolvedValue(
      stored(RESERVE, ledgerRequestHash(RESERVE)),
    );
    const callerTx = { caller: true } as unknown as DbClient;
    await service.post(callerTx, RESERVE);
    expect(repo.transaction).not.toHaveBeenCalled();
    expect(repo.insertEntry.mock.calls[0][0]).toBe(callerTx);
  });

  it('replays an existing key with the same request hash', async () => {
    repo.insertEntry.mockResolvedValue(null);
    repo.findEntryByKey.mockResolvedValue(
      stored(RESERVE, ledgerRequestHash(RESERVE)),
    );
    const result = await service.post(null, RESERVE);
    expect(result.replayed).toBe(true);
    expect(repo.insertPostings).not.toHaveBeenCalled();
    expect(result.entry).not.toHaveProperty('requestHash');
  });

  it('409s an existing key with a different request', async () => {
    repo.insertEntry.mockResolvedValue(null);
    repo.findEntryByKey.mockResolvedValue(stored(RESERVE, 'f'.repeat(64)));
    await expect(service.post(null, RESERVE)).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    );
  });

  it('maps the trigger’s min_balance violation to InsufficientCredits (402)', async () => {
    repo.insertEntry.mockResolvedValue(
      stored(RESERVE, ledgerRequestHash(RESERVE)),
    );
    repo.insertPostings.mockRejectedValue(
      rawFailure(
        '23514',
        'ERROR: insufficient balance: account=x code=customer_available balance=3000000 change=-5000000 min_balance=0',
      ),
    );
    const err = (await service
      .post(null, RESERVE)
      .catch((e: unknown) => e)) as InsufficientCreditsError;
    expect(err).toBeInstanceOf(InsufficientCreditsError);
    expect(err.getStatus()).toBe(402);
    expect(err.getResponse()).toMatchObject({
      error: 'insufficient_credits',
      account: 'customer_available',
      available_credits: '3.000000',
      required_credits: '5.000000',
    });
  });

  it('falls back to a fresh balance read for the bare CHECK', async () => {
    repo.insertEntry.mockResolvedValue(
      stored(RESERVE, ledgerRequestHash(RESERVE)),
    );
    repo.insertPostings.mockRejectedValue(
      rawFailure(
        '23514',
        'violates check constraint "ledger_accounts_min_balance_check"',
      ),
    );
    const err = (await service
      .post(null, RESERVE)
      .catch((e: unknown) => e)) as InsufficientCreditsError;
    expect(err).toBeInstanceOf(InsufficientCreditsError);
    expect(err.availableUcr).toBe(42n);
    expect(err.requiredUcr).toBe(5n);
  });

  it('maps a deadlock to a retryable LedgerContentionError without retrying', async () => {
    repo.insertEntry.mockRejectedValue(
      rawFailure('40P01', 'deadlock detected'),
    );
    const err = (await service
      .post(null, RESERVE)
      .catch((e: unknown) => e)) as LedgerContentionError;
    expect(err).toBeInstanceOf(LedgerContentionError);
    expect(err.reason).toBe('deadlock');
    expect(err.getResponse()).toMatchObject({ retryable: true });
    expect(repo.insertEntry).toHaveBeenCalledTimes(1);
  });

  it('rethrows unknown errors unchanged', async () => {
    const boom = new Error('boom');
    repo.insertEntry.mockRejectedValue(boom);
    await expect(service.post(null, RESERVE)).rejects.toBe(boom);
  });

  it('throws LedgerNotProvisioned when an account is missing', async () => {
    await expect(
      service.post(null, {
        ...RESERVE,
        postings: [
          { code: 'revenue_usage', amount: -5n },
          { code: 'customer_reserved', amount: 5n },
        ],
      }),
    ).rejects.toBeInstanceOf(LedgerNotProvisionedError);
    expect(repo.insertEntry).not.toHaveBeenCalled();
  });

  it('ensureTenantLedger runs on the given transaction, else the root client', async () => {
    await service.ensureTenantLedger(TENANT, tx);
    expect(repo.ensureTenantLedger).toHaveBeenLastCalledWith(tx, TENANT);
    await service.ensureTenantLedger(TENANT);
    expect(repo.ensureTenantLedger).toHaveBeenLastCalledWith(repo.root, TENANT);
  });
});

describe('validateEntry', () => {
  const ok = (): PostEntryInput => ({
    ...RESERVE,
    postings: RESERVE.postings.map((p) => ({ ...p })),
  });

  it('accepts a balanced 2-line entry', () => {
    expect(() => validateEntry(ok())).not.toThrow();
  });

  it.each<[string, (e: PostEntryInput) => void, RegExp]>([
    ['one posting', (e) => e.postings.pop(), /at least 2 postings/],
    ['unbalanced', (e) => (e.postings[0].amount = 6n), /sum to 1/],
    [
      'zero amount',
      (e) => {
        e.postings = [
          { code: 'customer_available', amount: 0n },
          { code: 'customer_reserved', amount: 0n },
        ];
      },
      /amount 0/,
    ],
    [
      'duplicate code',
      (e) => (e.postings[1].code = 'customer_available'),
      /appears twice/,
    ],
    [
      'unknown code',
      (e) => (e.postings[1].code = 'cash' as AccountCode),
      /unknown account code/,
    ],
    ['empty key', (e) => (e.idempotencyKey = ''), /idempotencyKey/],
    ['long key', (e) => (e.idempotencyKey = 'k'.repeat(256)), /idempotencyKey/],
    ['bad kind', (e) => (e.kind = 'topup' as 'grant'), /unknown entry kind/],
    ['long memo', (e) => (e.memo = 'm'.repeat(501)), /memo/],
  ])('rejects %s', (_label, mutate, message) => {
    const e = ok();
    mutate(e);
    expect(() => validateEntry(e)).toThrow(LedgerValidationError);
    expect(() => validateEntry(e)).toThrow(message);
  });
});
