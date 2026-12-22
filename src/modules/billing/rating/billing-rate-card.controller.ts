import { Controller, Get, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { TenantContext } from '../../../common/decorators/tenant-context.decorator';
import { AuthGuard } from '../../../common/guards/auth.guard';
import { AuthContext } from '../../../common/interfaces/auth-context.interface';
import { RateCardService, TenantRateCardResponse } from './rate-card.service';

@ApiTags('Billing')
@ApiBearerAuth('api-key')
@Controller('api/v1/billing')
@UseGuards(AuthGuard)
export class BillingRateCardController {
  constructor(private readonly service: RateCardService) {}

  @ApiOperation({
    summary: 'Effective rate card',
    description:
      'Prices effective now for the authenticated tenant: its own card per model, else the default card. Prices are credits per 1k tokens as decimal strings, with tokens_per_credit per tier.',
  })
  @ApiResponse({ status: 200, description: 'Effective prices per model' })
  @Get('rate-card')
  async rateCard(
    @TenantContext() ctx: AuthContext,
  ): Promise<TenantRateCardResponse> {
    return this.service.effectiveForTenant(ctx.tenantId);
  }
}
