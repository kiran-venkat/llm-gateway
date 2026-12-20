import { readFileSync } from 'fs';
import { resolve } from 'path';
import * as request from 'supertest';
import { Prisma } from '@prisma/client';
import { reservePostings } from '../../src/modules/billing/ledger/journal-shapes';
import {
  findBalanceDrift,
  findUnbalancedEntries,
} from '../../src/modules/billing/ledger/ledger-invariants';
import {
  IdempotencyConflictError,
  InsufficientCreditsError,
  LedgerContentionError,
} from '../../src/modules/billing/ledger/ledger.errors';
import { LedgerService } from '../../src/modules/billing/ledger/ledger.service';
import { ACCOUNT_CODES } from '../../src/modules/billing/ledger/ledger.types';
import { WalletService } from '../../src/modules/billing/wallet/wallet.service';
import { resetDb } from './helpers/db';
import { bootApp, TestApp } from './helpers/app';
import { REPO_ROOT } from './helpers/env';
import {
  accountIds,
  balances,
  insertTenant,
  rawEntry,
  rawInsertEntry,
  rawInsertPosting,
  stats,
} from './helpers/ledger';
import { flushRedis } from './helpers/redis';
import { seedMockTenant, SeededMockTenant } from './helpers/seed';

const ADMIN = `Bearer ${process.env.ADMIN_SECRET ?? ''}`;
const CREDIT = 1_000_000n;

interface EntryBody {
  id: string;
  kind: string;
  idempotency_key: string;
  posted_at: string;
  replayed?: boolean;
  postings: Array<{ account: string; side: string; amount: string }>;
}

interface LedgerPage {
  entries: EntryBody[];
  next_cursor: string | null;
}

/**
 * Billing slice 5: double-entry ledger + prepaid wallet. The invariants
 * (balanced entries, ≥ 2 postings, same-tenant postings, append-only,
 * balance = Σ postings, no overspend) are enforced by the database and
 * proven here with raw SQL that bypasses LedgerService, then under
 * concurrency through LedgerService. Not wired into the request path.
 */
describe('Ledger and wallet (slice 5)', () => {
  let t: TestApp;
  let a: SeededMockTenant;
  let b: SeededMockTenant;

  const ledger = (): LedgerService => t.app.get(LedgerService);
  const wallet = (): WalletService => t.app.get(WalletService);

  /** I1 + I2 for one tenant (or all), via the reusable SQL checks. */
  async function expectInvariants(tenantId?: string): Promise<void> {
    expect(await findUnbalancedEntries(t.prisma, tenantId)).toEqual([]);
    expect(await findBalanceDrift(t.prisma, tenantId)).toEqual([]);
  }

  async function grant(
    tenantId: string,
    amount: string,
    key: string,
    memo?: string,
  ): Promise<request.Response> {
    return request(t.server)
      .post(`/api/v1/admin/tenants/${tenantId}/credits`)
      .set('Authorization', ADMIN)
      .send({ amount, idempotency_key: key, ...(memo && { memo }) });
  }

  beforeAll(async () => {
    t = await bootApp();
  });

  afterAll(async () => {
    await t.drainQueues();
    await t.close();
  });

  beforeEach(async () => {
    await t.drainQueues();
    await resetDb(t.prisma);
    await flushRedis(t.redis);
    a = await seedMockTenant(t.prisma, 'ledger-a', { credits: null });
    b = await seedMockTenant(t.prisma, 'ledger-b', { credits: null });
    await ledger().ensureTenantLedger(a.tenantId);
    await ledger().ensureTenantLedger(b.tenantId);
  });

  // ── Criterion 1 + 2: the database enforces the rules (raw SQL) ─────────

  describe('database invariants, bypassing LedgerService', () => {
    it('a balanced raw entry commits and moves balances in normal-side orientation', async () => {
      const ids = await accountIds(t.prisma, a.tenantId);
      await rawEntry(t.prisma, a.tenantId, [
        [ids.grants, 7n * CREDIT],
        [ids.customer_available, -7n * CREDIT],
      ]);
      const bal = await balances(t.prisma, a.tenantId);
      expect(bal.grants).toBe(7n * CREDIT); // debit-normal: + debit
      expect(bal.customer_available).toBe(7n * CREDIT); // credit-normal: + credit
      await expectInvariants();
    });

    it('an unbalanced entry is accepted statement by statement and rejected at COMMIT', async () => {
      const ids = await accountIds(t.prisma, a.tenantId);
      let insertsSucceeded = false;
      let entryId = '';
      await expect(
        t.prisma.$transaction(async (tx) => {
          entryId = await rawInsertEntry(tx, a.tenantId);
          await rawInsertPosting(tx, entryId, ids.grants, 5n);
          await rawInsertPosting(tx, entryId, ids.customer_available, -4n);
          insertsSucceeded = true;
        }),
      ).rejects.toThrow(/unbalanced: postings sum to 1/);
      expect(insertsSucceeded).toBe(true);
      expect(
        await t.prisma.journalEntry.count({ where: { id: entryId } }),
      ).toBe(0);
      expect((await balances(t.prisma, a.tenantId)).grants).toBe(0n);
    });

    it('an entry with 1 posting fails at COMMIT', async () => {
      const ids = await accountIds(t.prisma, a.tenantId);
      await expect(
        t.prisma.$transaction(async (tx) => {
          const id = await rawInsertEntry(tx, a.tenantId);
          await rawInsertPosting(tx, id, ids.grants, 5n);
        }),
      ).rejects.toThrow(/has 1 posting\(s\); at least 2 are required/);
    });

    it('an entry with no postings fails at COMMIT', async () => {
      await expect(
        t.prisma.$transaction(async (tx) => {
          await rawInsertEntry(tx, a.tenantId);
        }),
      ).rejects.toThrow(/has 0 posting\(s\)/);
      expect(await t.prisma.journalEntry.count()).toBe(0);
    });

    it('a posting to another tenant’s account is rejected', async () => {
      const idsA = await accountIds(t.prisma, a.tenantId);
      const idsB = await accountIds(t.prisma, b.tenantId);
      await expect(
        rawEntry(t.prisma, a.tenantId, [
          [idsA.grants, 5n],
          [idsB.customer_available, -5n],
        ]),
      ).rejects.toThrow(
        /posting to ledger account .* of tenant .* from an entry of tenant/,
      );
      expect((await balances(t.prisma, b.tenantId)).customer_available).toBe(
        0n,
      );
    });

    it('a posting of 0 is rejected by its CHECK', async () => {
      const ids = await accountIds(t.prisma, a.tenantId);
      await expect(
        rawEntry(t.prisma, a.tenantId, [
          [ids.grants, 0n],
          [ids.customer_available, 0n],
        ]),
      ).rejects.toThrow(/ledger_postings_amount_check/);
    });

    it('overspend through raw SQL is a check_violation (I3)', async () => {
      const ids = await accountIds(t.prisma, a.tenantId);
      await expect(
        rawEntry(t.prisma, a.tenantId, [
          [ids.customer_available, 1n],
          [ids.customer_reserved, -1n],
        ]),
      ).rejects.toThrow(/23514[\s\S]*insufficient balance/);
    });

    it('UPDATE and DELETE on ledger_postings and journal_entries are rejected (append-only)', async () => {
      const ids = await accountIds(t.prisma, a.tenantId);
      const entryId = await rawEntry(t.prisma, a.tenantId, [
        [ids.grants, 3n],
        [ids.customer_available, -3n],
      ]);
      const statements = [
        Prisma.sql`UPDATE ledger_postings SET amount = amount * 2 WHERE entry_id = ${entryId}::uuid`,
        Prisma.sql`DELETE FROM ledger_postings WHERE entry_id = ${entryId}::uuid`,
        Prisma.sql`UPDATE journal_entries SET memo = 'edited' WHERE id = ${entryId}::uuid`,
        Prisma.sql`DELETE FROM journal_entries WHERE id = ${entryId}::uuid`,
      ];
      for (const sql of statements) {
        await expect(t.prisma.$executeRaw(sql)).rejects.toThrow(
          /is append-only/,
        );
      }
      expect(await t.prisma.ledgerPosting.count({ where: { entryId } })).toBe(
        2,
      );
      await expectInvariants();
    });

    it('ledger_accounts: balance changes only through postings; code/side mapping and identity are fixed', async () => {
      const ids = await accountIds(t.prisma, a.tenantId);
      await expect(
        t.prisma
          .$executeRaw`UPDATE ledger_accounts SET balance = 1000 WHERE id = ${ids.customer_available}::uuid`,
      ).rejects.toThrow(/balance changes only through ledger_postings/);
      await expect(
        t.prisma
          .$executeRaw`UPDATE ledger_accounts SET code = 'refunds' WHERE id = ${ids.grants}::uuid`,
      ).rejects.toThrow(/immutable/);
      await expect(
        t.prisma
          .$executeRaw`DELETE FROM ledger_accounts WHERE id = ${ids.grants}::uuid`,
      ).rejects.toThrow(/cannot be deleted/);
      // min_balance may change (slice 8: postpaid credit limit).
      await t.prisma
        .$executeRaw`UPDATE ledger_accounts SET min_balance = -5 WHERE id = ${ids.customer_available}::uuid`;

      const c = await insertTenant(t.prisma, 'side-check');
      await expect(
        t.prisma
          .$executeRaw`INSERT INTO ledger_accounts (tenant_id, code, normal_side) VALUES (${c}::uuid, 'customer_available', 'debit')`,
      ).rejects.toThrow(/ledger_accounts_code_side_check/);
      await expect(
        t.prisma
          .$executeRaw`INSERT INTO ledger_accounts (tenant_id, code, normal_side) VALUES (${c}::uuid, 'grants', 'credit')`,
      ).rejects.toThrow(/ledger_accounts_code_side_check/);
    });

    it('a reversing entry must reverse an entry of the same tenant', async () => {
      const ids = await accountIds(t.prisma, a.tenantId);
      const original = await rawEntry(t.prisma, a.tenantId, [
        [ids.grants, 3n],
        [ids.customer_available, -3n],
      ]);
      await expect(
        t.prisma.$executeRaw`
          INSERT INTO journal_entries (tenant_id, kind, idempotency_key, request_hash, reverses_entry_id)
          VALUES (${b.tenantId}::uuid, 'refund', 'x-tenant-reversal', ${'0'.repeat(64)}, ${original}::uuid)`,
      ).rejects.toThrow(/journal_entries_reverses_fkey/);
    });

    it('I2 holds after many raw-SQL entries, and the drift check does find drift', async () => {
      const ids = await accountIds(t.prisma, a.tenantId);
      await rawEntry(t.prisma, a.tenantId, [
        [ids.grants, 60n],
        [ids.customer_available, -60n],
      ]);
      for (let i = 1n; i <= 10n; i++) {
        await rawEntry(t.prisma, a.tenantId, [
          [ids.customer_available, i],
          [ids.customer_reserved, -i],
        ]);
      }
      await rawEntry(t.prisma, a.tenantId, [
        [ids.customer_reserved, 30n],
        [ids.revenue_usage, -20n],
        [ids.customer_available, -10n],
      ]);
      const bal = await balances(t.prisma, a.tenantId);
      expect(bal.customer_available).toBe(60n - 55n + 10n);
      expect(bal.customer_reserved).toBe(55n - 30n);
      expect(bal.revenue_usage).toBe(20n);
      await expectInvariants();

      // Prove the check is not vacuous: corrupt a cached balance inside a
      // transaction (guard trigger disabled, DDL is transactional), check,
      // then roll everything back.
      const rollback = new Error('rollback');
      let drift: Awaited<ReturnType<typeof findBalanceDrift>> = [];
      await expect(
        t.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`ALTER TABLE ledger_accounts DISABLE TRIGGER ledger_accounts_guard`;
          await tx.$executeRaw`UPDATE ledger_accounts SET balance = balance + 1 WHERE id = ${ids.revenue_usage}::uuid`;
          drift = await findBalanceDrift(tx, a.tenantId);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      expect(drift).toEqual([
        expect.objectContaining({
          code: 'revenue_usage',
          balance: 21n,
          expected: 20n,
        }),
      ]);
      await expectInvariants();
    });
  });

  // ── Criterion 3: grant idempotency ─────────────────────────────────────

  describe('grants', () => {
    it('same key + same body → one entry, the second call is a 200 replay', async () => {
      const first = await grant(a.tenantId, '50', 'welcome', 'Welcome');
      expect(first.status).toBe(201);
      const body = first.body as EntryBody;
      expect(body).toMatchObject({
        kind: 'grant',
        idempotency_key: 'grant:welcome',
        replayed: false,
      });
      expect(body.postings).toEqual([
        { account: 'grants', side: 'debit', amount: '50.000000' },
        { account: 'customer_available', side: 'credit', amount: '50.000000' },
      ]);

      const second = await grant(a.tenantId, '50', 'welcome', 'Welcome');
      expect(second.status).toBe(200);
      expect(second.body).toMatchObject({ id: body.id, replayed: true });

      expect(await t.prisma.journalEntry.count()).toBe(1);
      expect((await balances(t.prisma, a.tenantId)).customer_available).toBe(
        50n * CREDIT,
      );
      await expectInvariants();
    });

    it('same key + different amount → 409; same key for another tenant → 409', async () => {
      expect((await grant(a.tenantId, '50', 'k1')).status).toBe(201);
      const conflict = await grant(a.tenantId, '51', 'k1');
      expect(conflict.status).toBe(409);
      expect(conflict.body).toMatchObject({ error: 'idempotency_conflict' });
      expect((await grant(b.tenantId, '50', 'k1')).status).toBe(409);
      expect(await t.prisma.journalEntry.count()).toBe(1);
    });

    it('10 concurrent identical grants → one entry, one 201 and nine 200s', async () => {
      const results = await Promise.all(
        Array.from({ length: 10 }, () => grant(a.tenantId, '5', 'burst')),
      );
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([
        200, 200, 200, 200, 200, 200, 200, 200, 200, 201,
      ]);
      expect(new Set(results.map((r) => (r.body as EntryBody).id)).size).toBe(
        1,
      );
      expect((await balances(t.prisma, a.tenantId)).customer_available).toBe(
        5n * CREDIT,
      );
    });

    it('validates amount, key, tenant and admin auth', async () => {
      for (const amount of ['1.0000001', '-1', '1e3', 'abc', '1234567890123']) {
        expect((await grant(a.tenantId, amount, 'v')).status).toBe(400);
      }
      expect((await grant(a.tenantId, '0', 'v')).status).toBe(422);
      expect((await grant(a.tenantId, '1', '')).status).toBe(400);
      expect((await grant(a.tenantId, '1', 'k'.repeat(129))).status).toBe(400);
      expect(
        (await grant('00000000-0000-4000-8000-000000000000', '1', 'v')).status,
      ).toBe(404);
      const noAuth = await request(t.server)
        .post(`/api/v1/admin/tenants/${a.tenantId}/credits`)
        .send({ amount: '1', idempotency_key: 'v' });
      expect(noAuth.status).toBe(401);
      const tenantKey = await request(t.server)
        .post(`/api/v1/admin/tenants/${a.tenantId}/credits`)
        .set('Authorization', `Bearer ${a.apiKey}`)
        .send({ amount: '1', idempotency_key: 'v' });
      expect(tenantKey.status).toBe(403);
      expect(await t.prisma.journalEntry.count()).toBe(0);
    });

    it('a tenant created before slice 5 (no ledger rows) is provisioned lazily on grant', async () => {
      const c = await insertTenant(t.prisma, 'legacy');
      expect(
        await t.prisma.ledgerAccount.count({ where: { tenantId: c } }),
      ).toBe(0);
      expect((await grant(c, '1', 'legacy')).status).toBe(201);
      expect(
        await t.prisma.ledgerAccount.count({ where: { tenantId: c } }),
      ).toBe(8);
    });
  });

  describe('LedgerService', () => {
    it('maps overspend to InsufficientCredits with available and required credit strings', async () => {
      await grant(a.tenantId, '3', 'g');
      const err = (await ledger()
        .post(null, {
          tenantId: a.tenantId,
          kind: 'reserve',
          idempotencyKey: 'reserve:too-much',
          postings: reservePostings(5n * CREDIT),
        })
        .catch((e: unknown) => e)) as InsufficientCreditsError;
      expect(err).toBeInstanceOf(InsufficientCreditsError);
      expect(err.getStatus()).toBe(402);
      expect(err.getResponse()).toMatchObject({
        error: 'insufficient_credits',
        account: 'customer_available',
        available_credits: '3.000000',
        required_credits: '5.000000',
      });
      expect(
        await t.prisma.journalEntry.count({
          where: { idempotencyKey: 'reserve:too-much' },
        }),
      ).toBe(0);
    });

    it('runs inside the caller’s transaction and rolls back with it', async () => {
      await grant(a.tenantId, '10', 'g');
      const boom = new Error('caller failed later');
      await expect(
        t.prisma.$transaction(async (tx) => {
          await ledger().post(tx, {
            tenantId: a.tenantId,
            kind: 'reserve',
            idempotencyKey: 'reserve:in-tx',
            postings: reservePostings(4n * CREDIT),
          });
          const inTx = await tx.ledgerAccount.findFirstOrThrow({
            where: { tenantId: a.tenantId, code: 'customer_reserved' },
          });
          expect(inTx.balance).toBe(4n * CREDIT);
          throw boom;
        }),
      ).rejects.toBe(boom);
      const bal = await balances(t.prisma, a.tenantId);
      expect(bal.customer_available).toBe(10n * CREDIT);
      expect(bal.customer_reserved).toBe(0n);
    });

    it('a replay through the service returns the stored entry; a changed body is IdempotencyConflict', async () => {
      await grant(a.tenantId, '10', 'g');
      const input = {
        tenantId: a.tenantId,
        kind: 'reserve' as const,
        idempotencyKey: 'reserve:e1',
        postings: reservePostings(2n * CREDIT),
      };
      const first = await ledger().post(null, input);
      const again = await ledger().post(null, input);
      expect(again).toMatchObject({
        replayed: true,
        entry: { id: first.entry.id },
      });
      expect(again.postings).toHaveLength(2);
      await expect(
        ledger().post(null, {
          ...input,
          postings: reservePostings(3n * CREDIT),
        }),
      ).rejects.toBeInstanceOf(IdempotencyConflictError);
    });
  });

  // ── Criterion 4 + 5: concurrency ───────────────────────────────────────

  describe('concurrency', () => {
    /** Classify settled promises: ok / insufficient / contention / other. */
    function classify(results: PromiseSettledResult<unknown>[]) {
      const out = {
        ok: 0,
        insufficient: 0,
        contention: 0,
        other: [] as unknown[],
      };
      for (const r of results) {
        if (r.status === 'fulfilled') out.ok++;
        else if (r.reason instanceof InsufficientCreditsError)
          out.insufficient++;
        else if (r.reason instanceof LedgerContentionError) out.contention++;
        else out.other.push(r.reason);
      }
      return out;
    }

    it('100 credits, 500 parallel 1-credit reserves → exactly 100 succeed, 400 InsufficientCredits, no deadlocks (×3)', async () => {
      const wallTimes: number[] = [];
      for (let run = 1; run <= 3; run++) {
        const tenantId = await insertTenant(t.prisma, `conc-${run}`);
        await wallet().grant(tenantId, {
          amount: '100',
          idempotency_key: `conc-${run}`,
        });

        const started = performance.now();
        const results = await Promise.allSettled(
          Array.from({ length: 500 }, (_, i) =>
            ledger().post(null, {
              tenantId,
              kind: 'reserve',
              idempotencyKey: `reserve:conc-${run}-${i}`,
              postings: reservePostings(1n * CREDIT),
            }),
          ),
        );
        wallTimes.push(Math.round(performance.now() - started));

        const c = classify(results);
        expect(c.other).toEqual([]);
        expect(c).toMatchObject({ ok: 100, insufficient: 400, contention: 0 });

        const bal = await balances(t.prisma, tenantId);
        expect(bal.customer_available).toBe(0n);
        expect(bal.customer_reserved).toBe(100n * CREDIT);
        expect(
          await t.prisma.journalEntry.count({
            where: { tenantId, kind: 'reserve' },
          }),
        ).toBe(100);
        await expectInvariants(tenantId);
      }
      process.stdout.write(
        `\n[slice 5] 500 parallel reserves vs 100 credits, wall ms per run: ${wallTimes.join(', ')} ` +
          `(${JSON.stringify(stats(wallTimes))})\n`,
      );
    }, 180_000);

    it('200 parallel entries mixing grants and spends → no deadlocks, balances = Σ postings, available never < 0', async () => {
      const tenantId = await insertTenant(t.prisma, 'mixed');
      await wallet().grant(tenantId, {
        amount: '20',
        idempotency_key: 'mixed-seed',
      });

      // Deterministic mix: every third op is a 1-credit grant, the rest are
      // 2-credit reserves.
      const ops = Array.from({ length: 200 }, (_, i) =>
        i % 3 === 0
          ? () =>
              wallet().grant(tenantId, {
                amount: '1',
                idempotency_key: `mixed-g-${i}`,
              })
          : () =>
              ledger().post(null, {
                tenantId,
                kind: 'reserve',
                idempotencyKey: `reserve:mixed-${i}`,
                postings: reservePostings(2n * CREDIT),
              }),
      );

      // Sample available while the writes run.
      let running = true;
      const samples: bigint[] = [];
      const sampler = (async () => {
        while (running) {
          const row = await t.prisma.ledgerAccount.findFirstOrThrow({
            where: { tenantId, code: 'customer_available' },
          });
          samples.push(row.balance);
          await new Promise((r) => setTimeout(r, 2));
        }
      })();
      const results = await Promise.allSettled(ops.map((op) => op()));
      running = false;
      await sampler;

      const c = classify(results);
      expect(c.other).toEqual([]);
      expect(c.contention).toBe(0);
      const grants = ops.filter((_, i) => i % 3 === 0).length;
      expect(
        results.filter((r, i) => i % 3 === 0 && r.status === 'fulfilled'),
      ).toHaveLength(grants);
      const reservesOk = results.filter(
        (r, i) => i % 3 !== 0 && r.status === 'fulfilled',
      ).length;
      expect(c.ok).toBe(grants + reservesOk);

      const bal = await balances(t.prisma, tenantId);
      expect(bal.customer_available).toBe(
        (20n + BigInt(grants) - 2n * BigInt(reservesOk)) * CREDIT,
      );
      expect(bal.customer_reserved).toBe(2n * BigInt(reservesOk) * CREDIT);
      expect(bal.grants).toBe((20n + BigInt(grants)) * CREDIT);
      expect(bal.customer_available >= 0n).toBe(true);
      expect(samples.length).toBeGreaterThan(0);
      expect(samples.every((s) => s >= 0n)).toBe(true);
      await expectInvariants(tenantId);
    }, 120_000);
  });

  // ── Criterion 6: provisioning ──────────────────────────────────────────

  describe('provisioning', () => {
    it('a tenant created through the admin endpoint has a prepaid billing account and 8 ledger accounts', async () => {
      const res = await request(t.server)
        .post('/api/v1/tenants')
        .set('Authorization', ADMIN)
        .send({ name: 'New Co', slug: 'new-co' });
      expect(res.status).toBe(201);
      const tenantId = (res.body as { id: string }).id;

      const account = await t.prisma.billingAccount.findUniqueOrThrow({
        where: { tenantId },
      });
      expect(account).toMatchObject({
        mode: 'prepaid',
        defaultMaxTokens: 4096,
        creditLimitUcr: 0n,
        chargePartialOnProviderError: true,
      });

      const accounts = await t.prisma.ledgerAccount.findMany({
        where: { tenantId },
        orderBy: { code: 'asc' },
      });
      expect(
        accounts.map((x) => [x.code, x.normalSide, x.minBalance, x.balance]),
      ).toEqual([
        ['accounts_receivable', 'debit', null, 0n],
        ['customer_available', 'credit', 0n, 0n],
        ['customer_reserved', 'credit', 0n, 0n],
        ['grants', 'debit', null, 0n],
        ['refunds', 'debit', null, 0n],
        ['revenue_usage', 'credit', null, 0n],
        ['stripe_cash', 'debit', null, 0n],
        ['write_off', 'debit', null, 0n],
      ]);
      expect(accounts.map((x) => x.code).sort()).toEqual(
        [...ACCOUNT_CODES].sort(),
      );

      // ensureTenantLedger twice is a no-op.
      await ledger().ensureTenantLedger(tenantId);
      await ledger().ensureTenantLedger(tenantId);
      const again = await t.prisma.ledgerAccount.findMany({
        where: { tenantId },
        orderBy: { code: 'asc' },
      });
      expect(again.map((x) => x.id)).toEqual(accounts.map((x) => x.id));
      expect(await t.prisma.billingAccount.count({ where: { tenantId } })).toBe(
        1,
      );
    });

    it('the migration backfill SQL provisions existing tenants and is idempotent', async () => {
      const c = await insertTenant(t.prisma, 'backfill');
      const sql = readFileSync(
        resolve(
          REPO_ROOT,
          'prisma/migrations/20261220120000_billing_ledger/migration.sql',
        ),
        'utf8',
      );
      const backfill = sql.slice(sql.indexOf('-- ─── Backfill'));
      const statements = backfill
        .replace(/^\s*--.*$/gm, '')
        .split(';')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      expect(statements).toHaveLength(2);
      for (let i = 0; i < 2; i++) {
        for (const s of statements) await t.prisma.$executeRawUnsafe(s);
      }
      expect(
        await t.prisma.ledgerAccount.count({ where: { tenantId: c } }),
      ).toBe(8);
      expect(
        await t.prisma.billingAccount.count({ where: { tenantId: c } }),
      ).toBe(1);
      // Every tenant (a, b, c) has exactly 8 accounts.
      expect(await t.prisma.ledgerAccount.count()).toBe(24);
    });

    it('a failed provisioning rolls back the tenant too (same transaction)', async () => {
      jest
        .spyOn(ledger(), 'ensureTenantLedger')
        .mockRejectedValueOnce(new Error('provisioning failed'));
      const res = await request(t.server)
        .post('/api/v1/tenants')
        .set('Authorization', ADMIN)
        .send({ name: 'Doomed', slug: 'doomed' });
      expect(res.status).toBe(500);
      expect(await t.prisma.tenant.count({ where: { slug: 'doomed' } })).toBe(
        0,
      );
      jest.restoreAllMocks();
    });
  });

  // ── Criterion 7: wallet and ledger APIs ────────────────────────────────

  describe('APIs', () => {
    it('GET /billing/wallet returns credit strings', async () => {
      await grant(a.tenantId, '100', 'w');
      await ledger().post(null, {
        tenantId: a.tenantId,
        kind: 'reserve',
        idempotencyKey: 'reserve:w',
        postings: reservePostings(2_500_000n),
      });
      const res = await request(t.server)
        .get('/api/v1/billing/wallet')
        .set('Authorization', `Bearer ${a.apiKey}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        mode: 'prepaid',
        available: '97.500000',
        reserved: '2.500000',
        min_balance: '0.000000',
        spendable: '97.500000',
        currency: 'credits',
        usd_per_credit: '0.001',
      });

      const other = await request(t.server)
        .get('/api/v1/billing/wallet')
        .set('Authorization', `Bearer ${b.apiKey}`);
      expect(other.body).toMatchObject({
        available: '0.000000',
        reserved: '0.000000',
      });

      expect(
        (await request(t.server).get('/api/v1/billing/wallet')).status,
      ).toBe(401);
    });

    it('GET /billing/ledger pages across 3 pages, newest first, with no duplicates or gaps (incl. entries sharing posted_at)', async () => {
      // 15 entries one by one, then 10 in ONE transaction (same posted_at,
      // so the keyset must break ties on id).
      for (let i = 0; i < 15; i++) {
        expect((await grant(a.tenantId, '1', `page-${i}`)).status).toBe(201);
      }
      await t.prisma.$transaction(async (tx) => {
        for (let i = 0; i < 10; i++) {
          await ledger().post(tx, {
            tenantId: a.tenantId,
            kind: 'reserve',
            idempotencyKey: `reserve:page-${i}`,
            postings: reservePostings(1n),
          });
        }
      });
      // Tenant B's entries must never show up for A.
      await grant(b.tenantId, '1', 'b-only');

      const seen: EntryBody[] = [];
      let cursor: string | null = null;
      const pageSizes: number[] = [];
      do {
        const res: request.Response = await request(t.server)
          .get('/api/v1/billing/ledger')
          .query({ limit: 10, ...(cursor && { cursor }) })
          .set('Authorization', `Bearer ${a.apiKey}`);
        expect(res.status).toBe(200);
        const page = res.body as LedgerPage;
        pageSizes.push(page.entries.length);
        seen.push(...page.entries);
        cursor = page.next_cursor;
      } while (cursor);

      expect(pageSizes).toEqual([10, 10, 5]);
      const ids = seen.map((e) => e.id);
      expect(new Set(ids).size).toBe(25);
      const dbIds = (
        await t.prisma.journalEntry.findMany({
          where: { tenantId: a.tenantId },
          select: { id: true },
        })
      ).map((e) => e.id);
      expect([...ids].sort()).toEqual([...dbIds].sort());
      // Newest first: the 10 same-transaction reserves come first.
      expect(seen.slice(0, 10).every((e) => e.kind === 'reserve')).toBe(true);
      const times = seen.map((e) => Date.parse(e.posted_at));
      expect(times).toEqual([...times].sort((x, y) => y - x));
      expect(seen[0].postings).toEqual([
        { account: 'customer_available', side: 'debit', amount: '0.000001' },
        { account: 'customer_reserved', side: 'credit', amount: '0.000001' },
      ]);

      // kind filter
      const grantsOnly = await request(t.server)
        .get('/api/v1/billing/ledger')
        .query({ kind: 'grant', limit: 100 })
        .set('Authorization', `Bearer ${a.apiKey}`);
      expect((grantsOnly.body as LedgerPage).entries).toHaveLength(15);

      // Tenant B sees only its own entry.
      const bPage = await request(t.server)
        .get('/api/v1/billing/ledger')
        .set('Authorization', `Bearer ${b.apiKey}`);
      const bEntries = (bPage.body as LedgerPage).entries;
      expect(bEntries.map((e) => e.idempotency_key)).toEqual(['grant:b-only']);
      expect(bEntries.some((e) => ids.includes(e.id))).toBe(false);
    });

    it('a cursor from another tenant only narrows that tenant’s own entries', async () => {
      await grant(a.tenantId, '1', 'a1');
      await grant(a.tenantId, '1', 'a2');
      await grant(b.tenantId, '1', 'b1');
      const aPage = await request(t.server)
        .get('/api/v1/billing/ledger')
        .query({ limit: 1 })
        .set('Authorization', `Bearer ${a.apiKey}`);
      const aCursor = (aPage.body as LedgerPage).next_cursor as string;
      const bWithA = await request(t.server)
        .get('/api/v1/billing/ledger')
        .query({ cursor: aCursor })
        .set('Authorization', `Bearer ${b.apiKey}`);
      expect(bWithA.status).toBe(200);
      for (const e of (bWithA.body as LedgerPage).entries) {
        expect(e.idempotency_key).toBe('grant:b1');
      }
    });

    it('rejects a bad cursor, limit or kind with 400', async () => {
      const auth = `Bearer ${a.apiKey}`;
      for (const query of [
        { cursor: 'garbage' },
        { limit: 101 },
        { limit: 0 },
        { kind: 'topup' },
      ]) {
        const res = await request(t.server)
          .get('/api/v1/billing/ledger')
          .query(query)
          .set('Authorization', auth);
        expect(res.status).toBe(400);
      }
    });
  });
});
