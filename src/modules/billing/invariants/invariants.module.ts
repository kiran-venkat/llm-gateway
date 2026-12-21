import { Module } from '@nestjs/common';
import { InvariantsRepository } from './invariants.repository';
import { InvariantsService } from './invariants.service';

/**
 * Read-only billing invariant checks (plan §3.3). No controller yet: slice
 * 9's reconciliation job and admin API call InvariantsService.
 */
@Module({
  providers: [InvariantsRepository, InvariantsService],
  exports: [InvariantsService],
})
export class InvariantsModule {}
