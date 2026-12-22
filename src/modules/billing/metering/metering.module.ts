import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { RatingModule } from '../rating/rating.module';
import { LedgerModule } from '../ledger/ledger.module';
import { ReservationsModule } from '../reservations/reservations.module';
import { SettlementService } from '../settlement/settlement.service';
import { BillingSettleJob } from './billing-settle.job';
import { BILLING_SETTLE_QUEUE } from './metering.constants';
import { UsageEventsRepository } from './usage-events.repository';
import { UsageRecorder } from './usage-recorder.service';

/** Billing metering: usage_events (+ their charges), written by UsageRecorder. */
@Module({
  imports: [
    BullModule.registerQueue({ name: BILLING_SETTLE_QUEUE }),
    RatingModule,
    LedgerModule,
    ReservationsModule,
  ],
  providers: [
    UsageEventsRepository,
    UsageRecorder,
    SettlementService,
    BillingSettleJob,
  ],
  exports: [UsageRecorder],
})
export class MeteringModule {}
