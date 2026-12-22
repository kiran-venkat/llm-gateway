import { Injectable } from '@nestjs/common';
import { DbClient } from '../db-client';
import { UsageEvent } from '../metering/usage-event.types';
import { Tier, EventCharge, rateEvent } from './rating';
import { UsageChargesRepository } from './usage-charges.repository';

/** The tiers and markup a billable event is rated with. */
export interface RatingPrice {
  input: readonly Tier[];
  output: readonly Tier[];
  markupBps: number;
}

/**
 * Rates one billable event (plan §4.4, slice 4). Called by SettlementService
 * inside UsageRecorder.record()'s transaction, after the account locks and the
 * reservation lock. It advances usage_period_totals under its row lock and
 * prices the event telescoped against the totals before it.
 */
@Injectable()
export class UsageRater {
  constructor(private readonly charges: UsageChargesRepository) {}

  async rate(
    db: DbClient,
    event: UsageEvent,
    periodStart: Date,
    price: RatingPrice,
  ): Promise<EventCharge> {
    const before = await this.charges.addToPeriodTotals(
      db,
      {
        tenantId: event.tenantId,
        periodStart,
        provider: event.provider,
        model: event.model,
      },
      event.promptTokens,
      event.completionTokens,
    );
    return rateEvent(
      {
        tiers: price.input,
        before: before.inputBefore,
        tokens: BigInt(event.promptTokens),
      },
      {
        tiers: price.output,
        before: before.outputBefore,
        tokens: BigInt(event.completionTokens),
      },
      price.markupBps,
    );
  }
}
