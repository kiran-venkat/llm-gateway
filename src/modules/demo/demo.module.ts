import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { ApiKeysModule } from '../api-keys/api-keys.module';
import { ProvidersModule } from '../providers/providers.module';
import { TenantsModule } from '../tenants/tenants.module';
import { WalletModule } from '../billing/wallet/wallet.module';
import { DemoController, DemoEnabledGuard } from './demo.controller';
import { DemoService } from './demo.service';
import { DemoRepository } from './demo.repository';
import { TurnstileClient } from './turnstile.client';
import { DEMO_CLEANUP_QUEUE, DemoCleanupJob } from './demo-cleanup.job';

/**
 * Public demo (DEMO_MODE): POST /api/v1/demo/session and the cleanup job.
 * The gateway-side limits live in DemoLimitsGuard (used by GatewayController).
 */
@Module({
  imports: [
    BullModule.registerQueue({ name: DEMO_CLEANUP_QUEUE }),
    ApiKeysModule,
    ProvidersModule,
    TenantsModule,
    WalletModule,
  ],
  controllers: [DemoController],
  providers: [
    DemoService,
    DemoRepository,
    TurnstileClient,
    DemoCleanupJob,
    DemoEnabledGuard,
  ],
})
export class DemoModule {}
