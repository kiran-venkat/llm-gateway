import { Module } from '@nestjs/common';
import { LedgerRepository } from './ledger.repository';
import { LedgerService } from './ledger.service';

/**
 * Billing ledger: LedgerService is the only writer of billing_accounts,
 * ledger_accounts, journal_entries and ledger_postings. No imports beyond
 * the global PrismaModule, so TenantsModule can import it for provisioning.
 */
@Module({
  providers: [LedgerRepository, LedgerService],
  exports: [LedgerService],
})
export class LedgerModule {}
