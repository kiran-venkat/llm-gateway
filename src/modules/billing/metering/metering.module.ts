import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { BillingSettleJob } from './billing-settle.job';
import { BILLING_SETTLE_QUEUE } from './metering.constants';
import { UsageEventsRepository } from './usage-events.repository';
import { UsageRecorder } from './usage-recorder.service';

/** Billing metering: usage_events, written by UsageRecorder. */
@Module({
  imports: [BullModule.registerQueue({ name: BILLING_SETTLE_QUEUE })],
  providers: [UsageEventsRepository, UsageRecorder, BillingSettleJob],
  exports: [UsageRecorder],
})
export class MeteringModule {}
