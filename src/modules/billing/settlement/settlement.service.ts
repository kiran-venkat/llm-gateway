import { Injectable } from '@nestjs/common';
import { DbClient } from '../db-client';
import { UsageEvent } from '../metering/usage-event.types';
import {
  NonBillableReason,
  chargeBlockReason,
  periodStartOf,
} from '../rating/charge-policy';
import { RateCardRepository } from '../rating/rate-card.repository';
import { RatingPrice, UsageRater } from '../rating/usage-rater.service';
import {
  UsageChargesRepository,
  NewCharge,
} from '../rating/usage-charges.repository';
import {
  directSettlePostings,
  overrunSettlePostings,
  releasePostings,
  settlePostings,
} from '../ledger/journal-shapes';
import { LedgerService } from '../ledger/ledger.service';
import { PostingInput } from '../ledger/ledger.types';
import { ReservationRepository } from '../reservations/reservation.repository';
import { SettlementPlan, planSettlement } from './settlement-plan';

export interface SettleResult {
  charge: NewCharge;
  /** The journal entry this settle wrote, or null when nothing was posted. */
  journalEntryId: string | null;
  plan: SettlementPlan['kind'];
}

/**
 * Settles one freshly inserted usage event: its charge, its journal entry and
 * its reservation, in the caller's transaction (UsageRecorder.record, plan
 * §8, 6a). The lock order is fixed: the tenant's accounts (sorted by id) →
 * the reservation row → usage_period_totals.
 */
@Injectable()
export class SettlementService {
  constructor(
    private readonly reservations: ReservationRepository,
    private readonly ledger: LedgerService,
    private readonly rateCards: RateCardRepository,
    private readonly rater: UsageRater,
    private readonly charges: UsageChargesRepository,
  ) {}

  async settle(
    db: DbClient,
    event: UsageEvent,
    occurredAt: Date,
  ): Promise<SettleResult> {
    const periodStart = periodStartOf(occurredAt);
    await this.ledger.ensureTenantLedger(event.tenantId, db);
    const accounts = await this.reservations.lockTenantAccounts(
      db,
      event.tenantId,
    );
    const reservation = await this.reservations.lockByUsageEvent(db, event.id);
    const defaults = await this.reservations.billingDefaults(
      db,
      event.tenantId,
    );

    // 1. Billable? Policy first, then the price.
    let reason: NonBillableReason | null = chargeBlockReason(
      event.outcome,
      event.promptTokens,
      event.completionTokens,
      defaults.chargePartialOnProviderError,
    );
    let price: RatingPrice | null = null;
    let versionId: string | null = null;
    if (reason === null) {
      if (reservation !== null) {
        // Priced at reserve time (plan §4.4). A missing version price means
        // the rate card changed under a held reservation: fail loudly.
        const versionPrice = await this.rateCards.findVersionPrice(
          db,
          reservation.rateCardVersionId,
          event.provider,
          event.model,
        );
        if (versionPrice === null) {
          throw new Error(
            `reservation ${reservation.id} is priced by version ${reservation.rateCardVersionId}, which does not price ${event.provider}/${event.model}`,
          );
        }
        price = versionPrice;
        versionId = reservation.rateCardVersionId;
      } else {
        const effective = await this.rateCards.findEffective(
          event.tenantId,
          event.provider,
          event.model,
          occurredAt,
          db,
        );
        if (effective === null) {
          reason = 'unknown_model';
        } else {
          price = effective;
          versionId = effective.versionId;
        }
      }
    }

    // 2. Rate (advances period totals under its row lock).
    let totalUcr = 0n;
    let amounts = { inputUcr: 0n, outputUcr: 0n, markupUcr: 0n, totalUcr: 0n };
    if (reason === null && price !== null) {
      amounts = await this.rater.rate(db, event, periodStart, price);
      totalUcr = amounts.totalUcr;
    }

    // 3. Plan the journal from the locked balances.
    const available = accounts.get('customer_available');
    if (!available) {
      throw new Error(
        `customer_available missing for tenant ${event.tenantId}`,
      );
    }
    const headroomUcr = available.balance - (available.minBalance ?? 0n);
    const billable = reason === null;
    const heldReservation =
      reservation !== null && reservation.status === 'held'
        ? reservation
        : null;
    const plan = planSettlement({
      billable,
      chargedUcr: totalUcr,
      held: heldReservation ? { reservedUcr: heldReservation.amountUcr } : null,
      headroomUcr,
    });

    // A billable call with nothing to post and no reservation has no journal
    // to point at, so it is recorded as non-billable zero_amount.
    if (billable && plan.kind === 'none') {
      reason = 'zero_amount';
    }
    const finalBillable = reason === null;

    // 4. Journal entry (none for a non-billable call with nothing held).
    const journalEntryId =
      plan.kind === 'none' ? null : await this.postPlan(db, event, plan);

    // 5. Charge row (after the journal, so its id is known).
    const charge: NewCharge = {
      usageEventId: event.id,
      tenantId: event.tenantId,
      rateCardVersionId: finalBillable ? versionId : null,
      periodStart,
      ...(finalBillable
        ? amounts
        : { inputUcr: 0n, outputUcr: 0n, markupUcr: 0n, totalUcr: 0n }),
      billable: finalBillable,
      nonBillableReason: reason,
      journalEntryId: finalBillable ? journalEntryId : null,
    };
    await this.charges.insertCharge(db, charge);

    // 6. Resolve the held reservation.
    if (heldReservation) {
      const writtenOffUcr =
        plan.kind === 'overrun' || plan.kind === 'direct'
          ? plan.writtenOffUcr
          : 0n;
      await this.reservations.resolve(
        db,
        heldReservation.id,
        plan.kind === 'release' ? 'released' : 'settled',
        writtenOffUcr,
      );
    }

    return { charge, journalEntryId, plan: plan.kind };
  }

  private async postPlan(
    db: DbClient,
    event: UsageEvent,
    plan: Exclude<SettlementPlan, { kind: 'none' }>,
  ): Promise<string> {
    let kind: 'release' | 'settle' = 'settle';
    let key = `settle:${event.id}`;
    let postings: PostingInput[];
    switch (plan.kind) {
      case 'release':
        kind = 'release';
        key = `release:${event.id}`;
        postings = releasePostings(plan.reservedUcr);
        break;
      case 'settle':
        postings = settlePostings(plan.chargedUcr, plan.reservedUcr);
        break;
      case 'overrun':
        postings = overrunSettlePostings(
          plan.chargedUcr,
          plan.reservedUcr,
          plan.fromAvailableUcr,
          plan.writtenOffUcr,
        );
        break;
      case 'direct':
        postings = directSettlePostings(
          plan.chargedUcr,
          plan.fromAvailableUcr,
          plan.writtenOffUcr,
        );
        break;
    }
    const posted = await this.ledger.post(db, {
      tenantId: event.tenantId,
      kind,
      idempotencyKey: key,
      postings,
      reference: { type: 'usage_event', id: event.id },
    });
    return posted.entry.id;
  }
}
