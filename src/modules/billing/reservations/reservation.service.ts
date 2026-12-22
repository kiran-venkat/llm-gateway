import { Injectable } from '@nestjs/common';
import { AppConfigService } from '../../../config/config.service';
import { AppLoggerService } from '../../../common/logger/app-logger.service';
import { RateCardRepository } from '../rating/rate-card.repository';
import { UsageChargesRepository } from '../rating/usage-charges.repository';
import { periodStartOf } from '../rating/charge-policy';
import { reservationBound } from './reservation-bound';
import { promptTokenBound } from './reservation-bound';
import { reservePostings } from '../ledger/journal-shapes';
import { LedgerService } from '../ledger/ledger.service';
import { InsufficientCreditsError } from '../ledger/ledger.errors';
import {
  ModelNotPricedError,
  ReservationInsufficientCreditsError,
} from './reservation.errors';
import { ReservationRepository } from './reservation.repository';

/** What reserve() needs to know about one request. */
export interface ReserveInput {
  tenantId: string;
  apiKeyId: string;
  /** The server-generated usage event id; keys the reservation and its entry. */
  usageEventId: string;
  /** The resolved provider and model, after routing. */
  provider: string;
  model: string;
  messages: ReadonlyArray<{ content: string }>;
  /** The client's max_tokens, if it sent one. */
  maxTokens?: number;
  /** Call start, gateway clock: picks the rate-card version (plan §4.4). */
  at: Date;
}

/** What a successful reservation hands back to the gateway. */
export interface Reservation {
  reservationId: string;
  amountUcr: bigint;
  /** Spendable credits (available − min_balance) after the reservation. */
  availableUcr: bigint;
  /** The max_tokens the provider call must use (injected when absent, D5). */
  maxOutputTokens: number;
  promptTokenBound: number;
}

/**
 * Reserve credits before the provider call (plan 6a, D4). Runs in one
 * transaction: lock the tenant's accounts, read the bound inputs, post the
 * reserve entry (overspend is a CHECK violation → 402), insert the held
 * reservation. Fails closed on an unpriced model (422). Nothing here is
 * metered: a rejection means no provider call happened.
 */
@Injectable()
export class ReservationService {
  private readonly logger = new AppLoggerService(ReservationService.name);

  constructor(
    private readonly repo: ReservationRepository,
    private readonly ledger: LedgerService,
    private readonly rateCards: RateCardRepository,
    private readonly charges: UsageChargesRepository,
    private readonly config: AppConfigService,
  ) {}

  async reserve(input: ReserveInput): Promise<Reservation> {
    const price = await this.rateCards.findEffective(
      input.tenantId,
      input.provider,
      input.model,
      input.at,
    );
    if (price === null) {
      throw new ModelNotPricedError(input.provider, input.model);
    }

    const promptBound = promptTokenBound(input.messages);
    const periodStart = periodStartOf(input.at);
    const ttlSeconds = this.config.getReservationTtlSeconds();

    return this.repo.transaction(async (tx) => {
      await this.ledger.ensureTenantLedger(input.tenantId, tx);
      await this.repo.lockTenantAccounts(tx, input.tenantId);
      const defaults = await this.repo.billingDefaults(tx, input.tenantId);
      // TODO(billing D5): cap at the model's own output limit once a model
      // limits table exists; today the request value or the tenant default wins.
      const maxOutputTokens = input.maxTokens ?? defaults.defaultMaxTokens;
      // Read without a lock: totals only grow, so the bound stays an upper bound.
      const totals = await this.charges.periodTotals(tx, {
        tenantId: input.tenantId,
        periodStart,
        provider: input.provider,
        model: input.model,
      });
      const amountUcr = reservationBound(
        price,
        totals,
        promptBound,
        maxOutputTokens,
        price.markupBps,
      );

      let posted;
      try {
        posted = await this.ledger.post(tx, {
          tenantId: input.tenantId,
          kind: 'reserve',
          idempotencyKey: `reserve:${input.usageEventId}`,
          postings: reservePostings(amountUcr),
          reference: { type: 'usage_event', id: input.usageEventId },
        });
      } catch (err: unknown) {
        if (err instanceof InsufficientCreditsError) {
          throw new ReservationInsufficientCreditsError(
            amountUcr,
            err.availableUcr,
          );
        }
        throw err;
      }

      const reservationId = await this.repo.insert(tx, {
        tenantId: input.tenantId,
        apiKeyId: input.apiKeyId,
        usageEventId: input.usageEventId,
        amountUcr,
        rateCardVersionId: price.versionId,
        promptTokenBound: promptBound,
        maxOutputTokens,
        reserveEntryId: posted.entry.id,
        ttlSeconds,
      });

      const availableUcr = await this.repo.spendable(tx, input.tenantId);
      this.logger.log('Credits reserved', {
        usageEventId: input.usageEventId,
        tenantId: input.tenantId,
        amountUcr: amountUcr.toString(),
        maxOutputTokens,
      });
      return {
        reservationId,
        amountUcr,
        availableUcr,
        maxOutputTokens,
        promptTokenBound: promptBound,
      };
    });
  }
}
