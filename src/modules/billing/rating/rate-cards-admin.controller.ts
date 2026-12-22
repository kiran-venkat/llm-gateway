import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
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
import { AdminGuard } from '../../../common/guards/admin.guard';
import {
  CreateRateCardDto,
  CreateRateCardVersionDto,
} from './dto/rate-card.dto';
import {
  RateCardResponse,
  RateCardService,
  VersionResponse,
} from './rate-card.service';

/**
 * Rate-card management: admin only (Authorization: Bearer <ADMIN_SECRET>).
 * Never add AuthGuard here: tenant keys must not set prices.
 */
@ApiTags('Billing admin')
@ApiBearerAuth('api-key')
@Controller('api/v1/admin/rate-cards')
@UseGuards(AdminGuard)
export class RateCardsAdminController {
  constructor(private readonly service: RateCardService) {}

  @ApiOperation({
    summary: 'List rate cards (default card has tenant_id null)',
  })
  @ApiResponse({ status: 200, description: 'All rate cards' })
  @ApiResponse({ status: 401, description: 'Admin authorization required' })
  @Get()
  async list(): Promise<RateCardResponse[]> {
    return this.service.listCards();
  }

  @ApiOperation({
    summary: 'Create a tenant rate card',
    description:
      'One card per tenant. Prices are added as versions. Models the card does not price fall back to the default card.',
  })
  @ApiBody({ type: CreateRateCardDto })
  @ApiResponse({ status: 201, description: 'Card created' })
  @ApiResponse({ status: 404, description: 'Tenant not found' })
  @ApiResponse({ status: 409, description: 'Tenant already has a card' })
  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(@Body() dto: CreateRateCardDto): Promise<RateCardResponse> {
    return this.service.createTenantCard(dto);
  }

  @ApiOperation({
    summary: 'Schedule a rate-card version',
    description:
      'effective_from must be in the future and later than the latest version (an append-only timeline). A version is a complete price list: it must re-list every model the latest version prices, or name it in remove_models. The version number is max + 1. Effective versions are immutable (DB trigger).',
  })
  @ApiParam({ name: 'id', description: 'Rate card UUID' })
  @ApiBody({ type: CreateRateCardVersionDto })
  @ApiResponse({ status: 201, description: 'Version scheduled' })
  @ApiResponse({ status: 404, description: 'Rate card not found' })
  @ApiResponse({
    status: 422,
    description:
      'Invalid tiers; effective_from not in the future or not after the latest version; models of the latest version missing (listed in missing_models) and not in remove_models; or a remove_models entry the latest version does not price',
  })
  @Post(':id/versions')
  @HttpCode(HttpStatus.CREATED)
  async createVersion(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: CreateRateCardVersionDto,
  ): Promise<VersionResponse> {
    return this.service.createVersion(id, dto);
  }

  @ApiOperation({ summary: 'List a rate card’s versions, newest first' })
  @ApiParam({ name: 'id', description: 'Rate card UUID' })
  @ApiResponse({ status: 200, description: 'Versions with items' })
  @ApiResponse({ status: 404, description: 'Rate card not found' })
  @Get(':id/versions')
  async listVersions(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<VersionResponse[]> {
    return this.service.listVersions(id);
  }
}
