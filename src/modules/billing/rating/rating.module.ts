import { Module } from '@nestjs/common';
import { ApiKeysModule } from '../../api-keys/api-keys.module';
import { TenantsModule } from '../../tenants/tenants.module';
import { BillingRateCardController } from './billing-rate-card.controller';
import { RateCardRepository } from './rate-card.repository';
import { RateCardService } from './rate-card.service';
import { RateCardsAdminController } from './rate-cards-admin.controller';
import { UsageChargesRepository } from './usage-charges.repository';
import { UsageRater } from './usage-rater.service';

/**
 * Billing rating: rate cards (admin + tenant view) and UsageRater, which
 * MeteringModule runs inside UsageRecorder.record()'s transaction.
 */
@Module({
  // AuthGuard (tenant endpoint) needs ApiKeysRepository and TenantsService.
  imports: [ApiKeysModule, TenantsModule],
  controllers: [RateCardsAdminController, BillingRateCardController],
  providers: [
    RateCardRepository,
    UsageChargesRepository,
    UsageRater,
    RateCardService,
  ],
  exports: [UsageRater, RateCardRepository, UsageChargesRepository],
})
export class RatingModule {}
