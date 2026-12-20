import { createHash } from 'crypto';
import { PostEntryInput } from './ledger.types';

/**
 * SHA-256 (hex) of the canonical request behind a journal entry, stored as
 * journal_entries.request_hash. Same idempotency key + same hash → replay;
 * different hash → 409. Postings are sorted by code and amounts are decimal
 * strings, so order and BigInt never change the hash. effectiveAt counts
 * only when the caller set it (the default "now" differs on every retry).
 */
export function ledgerRequestHash(input: PostEntryInput): string {
  const canonical = {
    tenant_id: input.tenantId,
    kind: input.kind,
    postings: [...input.postings]
      .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
      .map((p) => [p.code, p.amount.toString()]),
    reference_type: input.reference?.type ?? null,
    reference_id: input.reference?.id ?? null,
    memo: input.memo ?? null,
    effective_at: input.effectiveAt?.toISOString() ?? null,
    reverses_entry_id: input.reversesEntryId ?? null,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
