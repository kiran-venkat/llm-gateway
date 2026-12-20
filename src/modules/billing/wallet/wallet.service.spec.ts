import {
  BadRequestException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AppConfigService } from '../../../config/config.service';
import { LedgerService } from '../ledger/ledger.service';
import { PostedEntry } from '../ledger/ledger.types';
import { decodeLedgerCursor, encodeLedgerCursor } from './ledger-cursor';
import { LedgerPageEntry, WalletRepository } from './wallet.repository';
import { WalletService } from './wallet.service';

const TENANT = '11111111-1111-4111-8111-111111111111';

function posted(replayed: boolean): PostedEntry {
  return {
    entry: {
      id: 'e1',
      tenantId: TENANT,
      kind: 'grant',
      idempotencyKey: 'grant:k1',
      referenceType: null,
      referenceId: null,
      effectiveAt: new Date('2026-12-20T00:00:00Z'),
      postedAt: new Date('2026-12-20T00:00:00Z'),
      memo: null,
      reversesEntryId: null,
    },
    postings: [
      {
        id: 'p1',
        entryId: 'e1',
        accountId: 'a1',
        code: 'customer_available',
        amount: -100_000_000n,
      },
      {
        id: 'p2',
        entryId: 'e1',
        accountId: 'a2',
        code: 'grants',
        amount: 100_000_000n,
      },
    ],
    replayed,
  };
}

function pageEntry(i: number): LedgerPageEntry {
  return {
    id: `0000000${i}-0000-4000-8000-000000000000`,
    kind: 'grant',
    idempotencyKey: `grant:${i}`,
    referenceType: null,
    referenceId: null,
    effectiveAt: new Date(0),
    postedAt: new Date(0),
    postedAtUs: String(1_000_000 - i),
    memo: null,
    reversesEntryId: null,
    postings: [],
  };
}

describe('WalletService', () => {
  let ledger: { post: jest.Mock; ensureTenantLedger: jest.Mock };
  let repo: {
    tenantExists: jest.Mock;
    wallet: jest.Mock;
    ledgerPage: jest.Mock;
  };
  let service: WalletService;

  beforeEach(() => {
    ledger = {
      post: jest.fn().mockResolvedValue(posted(false)),
      ensureTenantLedger: jest.fn().mockResolvedValue(undefined),
    };
    repo = {
      tenantExists: jest.fn().mockResolvedValue(true),
      wallet: jest.fn(),
      ledgerPage: jest.fn().mockResolvedValue([]),
    };
    const config = {
      getUsdPerCredit: () => '0.001',
    } as unknown as AppConfigService;
    service = new WalletService(
      ledger as unknown as LedgerService,
      repo as unknown as WalletRepository,
      config,
    );
  });

  describe('grant', () => {
    it('posts Dr grants · Cr customer_available under grant:{key}', async () => {
      const res = await service.grant(TENANT, {
        amount: '100',
        idempotency_key: 'k1',
        memo: 'hello',
      });
      expect(ledger.ensureTenantLedger).toHaveBeenCalledWith(TENANT);
      expect(ledger.post).toHaveBeenCalledWith(null, {
        tenantId: TENANT,
        kind: 'grant',
        idempotencyKey: 'grant:k1',
        postings: [
          { code: 'grants', amount: 100_000_000n },
          { code: 'customer_available', amount: -100_000_000n },
        ],
        memo: 'hello',
      });
      expect(res.replayed).toBe(false);
      expect(res.postings).toEqual([
        { account: 'grants', side: 'debit', amount: '100.000000' },
        { account: 'customer_available', side: 'credit', amount: '100.000000' },
      ]);
    });

    it('passes replayed through', async () => {
      ledger.post.mockResolvedValue(posted(true));
      const res = await service.grant(TENANT, {
        amount: '100',
        idempotency_key: 'k1',
      });
      expect(res.replayed).toBe(true);
    });

    it('rejects 0 with 422', async () => {
      await expect(
        service.grant(TENANT, { amount: '0.000000', idempotency_key: 'k' }),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(ledger.post).not.toHaveBeenCalled();
    });

    it('404s an unknown tenant', async () => {
      repo.tenantExists.mockResolvedValue(false);
      await expect(
        service.grant(TENANT, { amount: '1', idempotency_key: 'k' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('wallet', () => {
    it('returns credit strings and spendable = available − min', async () => {
      repo.wallet.mockResolvedValue({
        mode: 'prepaid',
        available: 100_000_000n,
        reserved: 2_500_000n,
        minBalance: 0n,
      });
      await expect(service.wallet(TENANT)).resolves.toEqual({
        mode: 'prepaid',
        available: '100.000000',
        reserved: '2.500000',
        min_balance: '0.000000',
        spendable: '100.000000',
        currency: 'credits',
        usd_per_credit: '0.001',
      });
      expect(ledger.ensureTenantLedger).not.toHaveBeenCalled();
    });

    it('postpaid: spendable includes the credit limit', async () => {
      repo.wallet.mockResolvedValue({
        mode: 'postpaid',
        available: -1_000_000n,
        reserved: 0n,
        minBalance: -50_000_000n,
      });
      const res = await service.wallet(TENANT);
      expect(res.available).toBe('-1.000000');
      expect(res.spendable).toBe('49.000000');
    });

    it('provisions lazily when the tenant has no ledger yet', async () => {
      repo.wallet.mockResolvedValueOnce(null).mockResolvedValueOnce({
        mode: 'prepaid',
        available: 0n,
        reserved: 0n,
        minBalance: 0n,
      });
      const res = await service.wallet(TENANT);
      expect(ledger.ensureTenantLedger).toHaveBeenCalledWith(TENANT);
      expect(res.available).toBe('0.000000');
    });
  });

  describe('history', () => {
    it('asks for limit + 1 and returns a cursor only when there is more', async () => {
      repo.ledgerPage.mockResolvedValue([1, 2, 3].map(pageEntry));
      const res = await service.history(TENANT, { limit: 2 });
      expect(repo.ledgerPage).toHaveBeenCalledWith(TENANT, 3, null, null);
      expect(res.entries).toHaveLength(2);
      expect(res.next_cursor).not.toBeNull();
      expect(decodeLedgerCursor(res.next_cursor as string)).toEqual({
        postedAtUs: String(1_000_000 - 2),
        id: pageEntry(2).id,
      });

      repo.ledgerPage.mockResolvedValue([pageEntry(3)]);
      const last = await service.history(TENANT, {
        limit: 2,
        cursor: res.next_cursor as string,
        kind: 'grant',
      });
      expect(repo.ledgerPage).toHaveBeenLastCalledWith(
        TENANT,
        3,
        { postedAtUs: String(1_000_000 - 2), id: pageEntry(2).id },
        'grant',
      );
      expect(last.next_cursor).toBeNull();
    });
  });
});

describe('ledger cursor', () => {
  it('round-trips', () => {
    const c = {
      postedAtUs: '1766188800123456',
      id: '0b9c6f1e-2c1d-4a7e-9f00-1234567890ab',
    };
    expect(decodeLedgerCursor(encodeLedgerCursor(c))).toEqual(c);
  });

  it.each([
    'not-base64!!',
    Buffer.from('[]').toString('base64url'),
    Buffer.from(
      '{"p":"1.5","i":"0b9c6f1e-2c1d-4a7e-9f00-1234567890ab"}',
    ).toString('base64url'),
    Buffer.from('{"p":"1","i":"x"}').toString('base64url'),
  ])('rejects %p with 400', (value) => {
    expect(() => decodeLedgerCursor(value)).toThrow(BadRequestException);
  });
});
