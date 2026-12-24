import { Module } from '@nestjs/common';
import { ApiKeysModule } from '../../api-keys/api-keys.module';
import { TenantsModule } from '../../tenants/tenants.module';
import { LedgerModule } from '../ledger/ledger.module';
import { BillingWalletController } from './billing-wallet.controller';
import { WalletAdminController } from './wallet-admin.controller';
import { WalletRepository } from './wallet.repository';
import { WalletService } from './wallet.service';

/** Prepaid wallet: admin grants, tenant balance and ledger history. */
@Module({
  // AuthGuard (tenant endpoints) needs ApiKeysRepository and TenantsService.
  imports: [ApiKeysModule, TenantsModule, LedgerModule],
  controllers: [WalletAdminController, BillingWalletController],
  providers: [WalletRepository, WalletService],
  // DemoModule grants each demo tenant its credits through WalletService.
  exports: [WalletService],
})
export class WalletModule {}
