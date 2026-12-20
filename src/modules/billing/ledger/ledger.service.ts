import { HttpException, Injectable } from '@nestjs/common';
import { DbClient } from '../db-client';
import {
  contentionReason,
  insufficientBalanceDetail,
} from './ledger-db-errors';
import {
  IdempotencyConflictError,
  InsufficientCreditsError,
  LedgerContentionError,
  LedgerNotProvisionedError,
  LedgerValidationError,
} from './ledger.errors';
import { LedgerRepository, StoredEntry } from './ledger.repository';
import { ledgerRequestHash } from './ledger-request-hash';
import {
  ACCOUNT_CODES,
  AccountCode,
  ENTRY_KINDS,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MAX_MEMO_LENGTH,
  JournalEntryRecord,
  PostEntryInput,
  PostedEntry,
  PostingRecord,
} from './ledger.types';

const MAX_REFERENCE_TYPE_LENGTH = 50;
const MAX_REFERENCE_ID_LENGTH = 255;

/**
 * The only writer of the ledger (plan §3.2, D3, D13, D14).
 *
 * post() inserts one journal entry and its postings. The database does the
 * rest: the posting trigger moves account balances (rejecting a posting to
 * another tenant's account), the CHECK on ledger_accounts turns overspend
 * into a constraint violation (→ InsufficientCreditsError), and deferred
 * triggers reject at COMMIT any entry that does not sum to 0 or has fewer
 * than 2 postings.
 */
@Injectable()
export class LedgerService {
  constructor(private readonly repo: LedgerRepository) {}

  /**
   * Post an entry. Runs in `tx` if given (slice 6 posts inside its settle
   * transaction), else in its own transaction.
   *
   * - Idempotent on `idempotencyKey`: same key + same request → the stored
   *   entry with `replayed: true`; same key + different request →
   *   IdempotencyConflictError (409).
   * - Postings are inserted sorted by account id, which fixes the order in
   *   which the balance trigger locks accounts: concurrent entries on one
   *   tenant cannot deadlock.
   * - Throws InsufficientCreditsError (402) when an account would go below
   *   its min_balance, LedgerContentionError (retryable) on deadlock,
   *   serialization failure or transaction timeout. It does not retry.
   *   After either, a caller-supplied `tx` is aborted and must roll back.
   */
  async post(tx: DbClient | null, input: PostEntryInput): Promise<PostedEntry> {
    validateEntry(input);
    const requestHash = ledgerRequestHash(input);
    const run = (db: DbClient): Promise<PostedEntry> =>
      this.postIn(db, input, requestHash);
    try {
      return tx ? await run(tx) : await this.repo.transaction(run);
    } catch (err) {
      throw await this.mapError(err, input);
    }
  }

  /**
   * Idempotent provisioning of a tenant's billing account and 8 ledger
   * accounts (INSERT … ON CONFLICT DO NOTHING). Runs in `tx` if given.
   */
  async ensureTenantLedger(tenantId: string, tx?: DbClient): Promise<void> {
    await this.repo.ensureTenantLedger(tx ?? this.repo.root, tenantId);
  }

  private async postIn(
    db: DbClient,
    input: PostEntryInput,
    requestHash: string,
  ): Promise<PostedEntry> {
    const codes = input.postings.map((p) => p.code);
    const ids = await this.repo.findAccountIds(db, input.tenantId, codes);
    const missing = codes.filter((c) => !ids.has(c));
    if (missing.length > 0) {
      throw new LedgerNotProvisionedError(input.tenantId, missing);
    }

    const inserted = await this.repo.insertEntry(db, {
      tenantId: input.tenantId,
      kind: input.kind,
      idempotencyKey: input.idempotencyKey,
      referenceType: input.reference?.type ?? null,
      referenceId: input.reference?.id ?? null,
      effectiveAt: input.effectiveAt ?? null,
      memo: input.memo ?? null,
      reversesEntryId: input.reversesEntryId ?? null,
      requestHash,
    });

    if (!inserted) {
      // ON CONFLICT waited for the other writer to commit, so the row is there.
      const existing = await this.repo.findEntryByKey(db, input.idempotencyKey);
      if (!existing) {
        throw new Error(
          `journal entry with key '${input.idempotencyKey}' conflicted but was not found`,
        );
      }
      if (existing.requestHash !== requestHash) {
        throw new IdempotencyConflictError(input.idempotencyKey, existing.id);
      }
      return {
        entry: toEntryRecord(existing),
        postings: await this.repo.postingsOf(db, existing.id),
        replayed: true,
      };
    }

    const sorted = input.postings
      .map((p) => ({
        code: p.code,
        accountId: ids.get(p.code) as string,
        amount: p.amount,
      }))
      .sort((a, b) =>
        a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0,
      );
    const rows = await this.repo.insertPostings(db, inserted.id, sorted);
    const codeOf = new Map(sorted.map((p) => [p.accountId, p.code]));
    const postings: PostingRecord[] = rows.map((r) => ({
      id: r.id,
      entryId: inserted.id,
      accountId: r.accountId,
      code: codeOf.get(r.accountId) as AccountCode,
      amount: r.amount,
    }));

    return { entry: toEntryRecord(inserted), postings, replayed: false };
  }

  private async mapError(
    err: unknown,
    input: PostEntryInput,
  ): Promise<unknown> {
    if (
      err instanceof HttpException ||
      err instanceof LedgerValidationError ||
      err instanceof LedgerNotProvisionedError
    ) {
      return err;
    }

    const detail = insufficientBalanceDetail(err);
    if (detail) {
      if (
        detail.code !== null &&
        detail.balance !== null &&
        detail.change !== null &&
        detail.minBalance !== null
      ) {
        return new InsufficientCreditsError(
          detail.code,
          detail.balance - detail.minBalance,
          -detail.change,
        );
      }
      // The bare CHECK fired (not the trigger's message): report the
      // customer's spendable balance, read outside the failed transaction.
      const required = input.postings
        .filter((p) => p.code === 'customer_available' && p.amount > 0n)
        .reduce((sum, p) => sum + p.amount, 0n);
      const spendable = await this.repo
        .spendable(this.repo.root, input.tenantId, 'customer_available')
        .catch(() => null);
      return new InsufficientCreditsError(
        'customer_available',
        spendable ?? 0n,
        required,
      );
    }

    const reason = contentionReason(err);
    if (reason) return new LedgerContentionError(reason);
    return err;
  }
}

function toEntryRecord(s: StoredEntry): JournalEntryRecord {
  return {
    id: s.id,
    tenantId: s.tenantId,
    kind: s.kind,
    idempotencyKey: s.idempotencyKey,
    referenceType: s.referenceType,
    referenceId: s.referenceId,
    effectiveAt: s.effectiveAt,
    postedAt: s.postedAt,
    memo: s.memo,
    reversesEntryId: s.reversesEntryId,
  };
}

/** Σ = 0, ≥ 2 postings, no zero amounts, known and distinct codes. */
export function validateEntry(input: PostEntryInput): void {
  const fail = (msg: string): never => {
    throw new LedgerValidationError(msg);
  };
  if (!input.tenantId) fail('tenantId is required');
  if (!(ENTRY_KINDS as readonly string[]).includes(input.kind)) {
    fail(`unknown entry kind '${input.kind}'`);
  }
  const key = input.idempotencyKey ?? '';
  if (key.length < 1 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    fail(`idempotencyKey must be 1–${MAX_IDEMPOTENCY_KEY_LENGTH} characters`);
  }
  if (input.memo !== undefined && input.memo.length > MAX_MEMO_LENGTH) {
    fail(`memo must be at most ${MAX_MEMO_LENGTH} characters`);
  }
  if (input.reference) {
    const { type, id } = input.reference;
    if (!type || type.length > MAX_REFERENCE_TYPE_LENGTH) {
      fail(`reference.type must be 1–${MAX_REFERENCE_TYPE_LENGTH} characters`);
    }
    if (!id || id.length > MAX_REFERENCE_ID_LENGTH) {
      fail(`reference.id must be 1–${MAX_REFERENCE_ID_LENGTH} characters`);
    }
  }
  if (input.postings.length < 2) {
    fail(`an entry needs at least 2 postings, got ${input.postings.length}`);
  }
  const seen = new Set<string>();
  let sum = 0n;
  for (const p of input.postings) {
    if (!(ACCOUNT_CODES as readonly string[]).includes(p.code)) {
      fail(`unknown account code '${p.code}'`);
    }
    if (seen.has(p.code)) fail(`account '${p.code}' appears twice`);
    seen.add(p.code);
    if (typeof p.amount !== 'bigint') fail('posting amounts must be bigint');
    if (p.amount === 0n) fail(`posting to '${p.code}' has amount 0`);
    sum += p.amount;
  }
  if (sum !== 0n) fail(`postings sum to ${sum}, not 0`);
}
