import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AppConfigService } from '../../../config/config.service';
import { formatCredits, parseCredits } from '../credits.util';
import { grantPostings } from '../ledger/journal-shapes';
import { LedgerService } from '../ledger/ledger.service';
import {
  AccountCode,
  EntryKind,
  JournalEntryRecord,
  NormalSide,
  PostedEntry,
} from '../ledger/ledger.types';
import {
  DEFAULT_LEDGER_PAGE,
  GrantCreditsDto,
  LedgerQueryDto,
} from './dto/wallet.dto';
import { decodeLedgerCursor, encodeLedgerCursor } from './ledger-cursor';
import { WalletRepository } from './wallet.repository';

// ── Response shapes (snake_case, money as credit decimal strings, D1) ─────

export interface PostingResponse {
  account: AccountCode;
  /** Which side of the account the posting is on. */
  side: NormalSide;
  /** Absolute value, credits. */
  amount: string;
}

export interface EntryResponse {
  id: string;
  kind: EntryKind;
  idempotency_key: string;
  reference_type: string | null;
  reference_id: string | null;
  memo: string | null;
  effective_at: string;
  posted_at: string;
  reverses_entry_id: string | null;
  postings: PostingResponse[];
}

export interface GrantResponse extends EntryResponse {
  replayed: boolean;
}

export interface WalletResponse {
  mode: 'prepaid' | 'postpaid';
  available: string;
  reserved: string;
  min_balance: string | null;
  /** available − min_balance: what the tenant can still spend. */
  spendable: string;
  currency: 'credits';
  usd_per_credit: string;
}

export interface LedgerPageResponse {
  entries: EntryResponse[];
  next_cursor: string | null;
}

/** Idempotency keys of admin grants live in their own namespace. */
export const GRANT_KEY_PREFIX = 'grant:';

/**
 * Prepaid wallet (D7: one per tenant): admin grants, the tenant's balance
 * and its journal history. Writes go through LedgerService; reads are
 * tenant-scoped. Ledger accounts are provisioned lazily here too, for
 * tenants created before slice 5 by other paths (e.g. the seed script).
 */
@Injectable()
export class WalletService {
  constructor(
    private readonly ledger: LedgerService,
    private readonly repo: WalletRepository,
    private readonly config: AppConfigService,
  ) {}

  async grant(tenantId: string, dto: GrantCreditsDto): Promise<GrantResponse> {
    const amount = parseCredits(dto.amount);
    if (amount <= 0n) {
      throw new UnprocessableEntityException({
        error: 'invalid_amount',
        message: 'amount must be greater than 0',
      });
    }
    if (!(await this.repo.tenantExists(tenantId))) {
      throw new NotFoundException(`Tenant with id '${tenantId}' not found`);
    }
    await this.ledger.ensureTenantLedger(tenantId);

    const posted = await this.ledger.post(null, {
      tenantId,
      kind: 'grant',
      idempotencyKey: `${GRANT_KEY_PREFIX}${dto.idempotency_key}`,
      postings: grantPostings(amount),
      ...(dto.memo !== undefined && { memo: dto.memo }),
    });
    return { ...toPostedResponse(posted), replayed: posted.replayed };
  }

  async wallet(tenantId: string): Promise<WalletResponse> {
    let row = await this.repo.wallet(tenantId);
    if (!row) {
      await this.ledger.ensureTenantLedger(tenantId);
      row = await this.repo.wallet(tenantId);
    }
    if (!row) {
      throw new Error(`ledger accounts missing for tenant ${tenantId}`);
    }
    const spendable = row.available - (row.minBalance ?? 0n);
    return {
      mode: row.mode,
      available: formatCredits(row.available),
      reserved: formatCredits(row.reserved),
      min_balance:
        row.minBalance === null ? null : formatCredits(row.minBalance),
      spendable: formatCredits(spendable),
      currency: 'credits',
      usd_per_credit: this.config.getUsdPerCredit(),
    };
  }

  async history(
    tenantId: string,
    query: LedgerQueryDto,
  ): Promise<LedgerPageResponse> {
    const limit = query.limit ?? DEFAULT_LEDGER_PAGE;
    const cursor = query.cursor ? decodeLedgerCursor(query.cursor) : null;
    // One extra row tells us whether there is a next page.
    const rows = await this.repo.ledgerPage(
      tenantId,
      limit + 1,
      cursor,
      query.kind ?? null,
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      entries: page.map((e) =>
        toEntryResponse(
          {
            id: e.id,
            tenantId,
            kind: e.kind,
            idempotencyKey: e.idempotencyKey,
            referenceType: e.referenceType,
            referenceId: e.referenceId,
            effectiveAt: e.effectiveAt,
            postedAt: e.postedAt,
            memo: e.memo,
            reversesEntryId: e.reversesEntryId,
          },
          e.postings,
        ),
      ),
      next_cursor:
        rows.length > limit && last
          ? encodeLedgerCursor({ postedAtUs: last.postedAtUs, id: last.id })
          : null,
    };
  }
}

export function toPostingResponse(p: {
  code: AccountCode;
  amount: bigint;
}): PostingResponse {
  return {
    account: p.code,
    side: p.amount > 0n ? 'debit' : 'credit',
    amount: formatCredits(p.amount < 0n ? -p.amount : p.amount),
  };
}

function toEntryResponse(
  e: JournalEntryRecord,
  postings: Array<{ code: AccountCode; amount: bigint }>,
): EntryResponse {
  return {
    id: e.id,
    kind: e.kind,
    idempotency_key: e.idempotencyKey,
    reference_type: e.referenceType,
    reference_id: e.referenceId,
    memo: e.memo,
    effective_at: e.effectiveAt.toISOString(),
    posted_at: e.postedAt.toISOString(),
    reverses_entry_id: e.reversesEntryId,
    // Debits first, then credits; stable by account code.
    postings: [...postings]
      .sort(
        (a, b) =>
          Number(b.amount > 0n) - Number(a.amount > 0n) ||
          a.code.localeCompare(b.code),
      )
      .map(toPostingResponse),
  };
}

function toPostedResponse(posted: PostedEntry): EntryResponse {
  return toEntryResponse(posted.entry, posted.postings);
}
