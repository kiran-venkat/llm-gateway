import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { LedgerModule } from '../ledger/ledger.module';
import { RatingModule } from '../rating/rating.module';
import { RESERVATION_SWEEP_QUEUE } from './reservation-sweeper';
import { ReservationRepository } from './reservation.repository';
import { ReservationService } from './reservation.service';
import { ReservationSweeper } from './reservation-sweeper';

/** Reserve (before the provider call) and the expiry sweeper (plan 6a). */
@Module({
  imports: [
    BullModule.registerQueue({ name: RESERVATION_SWEEP_QUEUE }),
    LedgerModule,
    RatingModule,
  ],
  providers: [ReservationRepository, ReservationService, ReservationSweeper],
  exports: [ReservationService, ReservationRepository],
})
export class ReservationsModule {}
