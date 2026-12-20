import { Injectable } from '@nestjs/common';
import { DbClient } from '../db-client';
import { UsageEvent } from '../metering/usage-event.types';
import { nonBillableReasonFor, periodStartOf } from './charge-policy';
import { RateCardRepository } from './rate-card.repository';
import { rateEvent } from './rating';
import { NewCharge, UsageChargesRepository } from './usage-charges.repository';

/**
 * Turns one freshly inserted usage event into its usage_charges row, on the
 * caller's transaction (UsageRecorder.record). Never called for a duplicate.
 *
 * Order inside the transaction: price lookup (read only), then the
 * usage_period_totals row lock (INSERT … ON CONFLICT DO UPDATE), then the
 * charge insert. Only billable events touch usage_period_totals.
 */
@Injectable()
export class UsageRater {
  constructor(
    private readonly rateCards: RateCardRepository,
    private readonly charges: UsageChargesRepository,
  ) {}

  /**
   * @param occurredAt the STORED occurred_at (after the skew clamp): it
   *   picks both the period and the rate-card version.
   */
  async chargeEvent(
    db: DbClient,
    event: UsageEvent,
    occurredAt: Date,
  ): Promise<NewCharge> {
    const periodStart = periodStartOf(occurredAt);
    const base = {
      usageEventId: event.id,
      tenantId: event.tenantId,
      periodStart,
    };
    const notBillable = (
      reason: NonNullable<NewCharge['nonBillableReason']>,
    ): NewCharge => ({
      ...base,
      rateCardVersionId: null,
      inputUcr: 0n,
      outputUcr: 0n,
      markupUcr: 0n,
      totalUcr: 0n,
      billable: false,
      nonBillableReason: reason,
    });

    let charge: NewCharge;
    const reason = nonBillableReasonFor(
      event.outcome,
      event.promptTokens,
      event.completionTokens,
    );
    const price =
      reason === null
        ? await this.rateCards.findEffective(
            event.tenantId,
            event.provider,
            event.model,
            occurredAt,
            db,
          )
        : null;

    if (reason !== null) {
      charge = notBillable(reason);
    } else if (price === null) {
      charge = notBillable('unknown_model');
    } else {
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
      const amounts = rateEvent(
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
      charge = {
        ...base,
        rateCardVersionId: price.versionId,
        ...amounts,
        billable: true,
        nonBillableReason: null,
      };
    }

    await this.charges.insertCharge(db, charge);
    return charge;
  }
}
