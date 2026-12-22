import {
  Body,
  Controller,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Response } from 'express';
import { AdminGuard } from '../../../common/guards/admin.guard';
import { GrantCreditsDto } from './dto/wallet.dto';
import { GrantResponse, WalletService } from './wallet.service';

/**
 * Credit grants: admin only (Authorization: Bearer <ADMIN_SECRET>).
 * Never add AuthGuard here: tenant keys must not mint credits.
 */
@ApiTags('Billing admin')
@ApiBearerAuth('api-key')
@Controller('api/v1/admin/tenants')
@UseGuards(AdminGuard)
export class WalletAdminController {
  constructor(private readonly service: WalletService) {}

  @ApiOperation({
    summary: 'Grant credits to a tenant',
    description:
      'Posts Dr grants · Cr customer_available. Idempotent on idempotency_key: a repeat with the same body returns the original entry with replayed: true (200); the same key with a different body is 409.',
  })
  @ApiParam({ name: 'id', description: 'Tenant UUID' })
  @ApiBody({ type: GrantCreditsDto })
  @ApiResponse({ status: 201, description: 'Grant posted' })
  @ApiResponse({ status: 200, description: 'Replay of an earlier grant' })
  @ApiResponse({ status: 400, description: 'Invalid amount or key' })
  @ApiResponse({ status: 401, description: 'Admin authorization required' })
  @ApiResponse({ status: 404, description: 'Tenant not found' })
  @ApiResponse({
    status: 409,
    description: 'idempotency_key already used with a different body',
  })
  @ApiResponse({ status: 422, description: 'amount is 0' })
  @Post(':id/credits')
  async grant(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: GrantCreditsDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<GrantResponse> {
    const result = await this.service.grant(id, dto);
    res.status(result.replayed ? HttpStatus.OK : HttpStatus.CREATED);
    return result;
  }
}
