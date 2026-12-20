import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { TenantContext } from '../../../common/decorators/tenant-context.decorator';
import { AuthGuard } from '../../../common/guards/auth.guard';
import { AuthContext } from '../../../common/interfaces/auth-context.interface';
import { LedgerQueryDto } from './dto/wallet.dto';
import {
  LedgerPageResponse,
  WalletResponse,
  WalletService,
} from './wallet.service';

@ApiTags('Billing')
@ApiBearerAuth('api-key')
@Controller('api/v1/billing')
@UseGuards(AuthGuard)
export class BillingWalletController {
  constructor(private readonly service: WalletService) {}

  @ApiOperation({
    summary: 'Wallet balance',
    description:
      'The authenticated tenant’s wallet. Amounts are credits as decimal strings; spendable = available − min_balance.',
  })
  @ApiResponse({ status: 200, description: 'Wallet' })
  @Get('wallet')
  async wallet(@TenantContext() ctx: AuthContext): Promise<WalletResponse> {
    return this.service.wallet(ctx.tenantId);
  }

  @ApiOperation({
    summary: 'Ledger history',
    description:
      'The tenant’s journal entries with their postings, newest first. Pass next_cursor as cursor for the next page.',
  })
  @ApiResponse({ status: 200, description: 'One page of entries' })
  @ApiResponse({ status: 400, description: 'Invalid cursor, limit or kind' })
  @Get('ledger')
  async ledger(
    @TenantContext() ctx: AuthContext,
    @Query() query: LedgerQueryDto,
  ): Promise<LedgerPageResponse> {
    return this.service.history(ctx.tenantId, query);
  }
}
