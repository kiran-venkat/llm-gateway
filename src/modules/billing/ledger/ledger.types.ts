/**
 * Ledger vocabulary (plan §3.2). Amounts are BIGINT micro-credits (D1).
 * A posting amount is signed: + debit, − credit. An account's balance is
 * kept in its normal-side orientation, so a credit-normal account (the
 * customer's money, revenue) grows with credits.
 */

export const ACCOUNT_CODES = [
  'customer_available',
  'customer_reserved',
  'revenue_usage',
  'grants',
  'accounts_receivable',
  'stripe_cash',
  'write_off',
  'refunds',
] as const;
export type AccountCode = (typeof ACCOUNT_CODES)[number];

export type NormalSide = 'debit' | 'credit';

/** Fixed mapping, also enforced by a CHECK on ledger_accounts. */
export const NORMAL_SIDE: Readonly<Record<AccountCode, NormalSide>> = {
  customer_available: 'credit',
  customer_reserved: 'credit',
  revenue_usage: 'credit',
  grants: 'debit',
  accounts_receivable: 'debit',
  stripe_cash: 'debit',
  write_off: 'debit',
  refunds: 'debit',
};

export const ENTRY_KINDS = [
  'grant',
  'reserve',
  'settle',
  'release',
  'refund',
  'invoice',
  'payment',
  'adjustment',
  'write_off',
] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];

export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
export const MAX_MEMO_LENGTH = 500;

/** One line of an entry: signed µcr on the tenant's account `code`. */
export interface PostingInput {
  code: AccountCode;
  amount: bigint;
}

export interface EntryReference {
  type: string;
  id: string;
}

export interface PostEntryInput {
  tenantId: string;
  kind: EntryKind;
  /** Globally unique, e.g. `grant:{admin key}`, `reserve:{usage event id}`. */
  idempotencyKey: string;
  postings: PostingInput[];
  reference?: EntryReference;
  memo?: string;
  effectiveAt?: Date;
  reversesEntryId?: string;
}

export interface JournalEntryRecord {
  id: string;
  tenantId: string;
  kind: EntryKind;
  idempotencyKey: string;
  referenceType: string | null;
  referenceId: string | null;
  effectiveAt: Date;
  postedAt: Date;
  memo: string | null;
  reversesEntryId: string | null;
}

export interface PostingRecord {
  id: string;
  entryId: string;
  accountId: string;
  code: AccountCode;
  amount: bigint;
}

export interface PostedEntry {
  entry: JournalEntryRecord;
  postings: PostingRecord[];
  /** True when the idempotency key already existed with the same request. */
  replayed: boolean;
}
