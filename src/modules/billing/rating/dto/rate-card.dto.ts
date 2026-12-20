import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { DIRECTIONS, Direction, MAX_MARKUP_BPS } from '../rating';

export const MAX_VERSION_ITEMS = 1000;

export class CreateRateCardDto {
  @ApiProperty({
    description: 'Tenant that gets its own card (one per tenant)',
  })
  @IsUUID()
  tenant_id!: string;

  @ApiProperty({ required: false, example: 'Acme negotiated prices' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name?: string;
}

export class RateCardItemDto {
  @ApiProperty({ example: 'mock' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  provider!: string;

  @ApiProperty({ example: 'mock-small' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  model!: string;

  @ApiProperty({ enum: DIRECTIONS })
  @IsIn(DIRECTIONS)
  direction!: Direction;

  @ApiProperty({
    example: 0,
    description: 'First period-to-date token priced at this tier',
  })
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  tier_start_tokens!: number;

  @ApiProperty({
    example: 500000,
    description: 'Price in micro-credits per 1,000 tokens',
  })
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  ucr_per_1k_tokens!: number;
}

export class CreateRateCardVersionDto {
  @ApiProperty({
    example: '2027-01-01T00:00:00.000Z',
    description:
      'Must be in the future (DB clock). Versions are immutable once effective.',
  })
  @IsISO8601({ strict: true })
  effective_from!: string;

  @ApiProperty({ example: 2000, minimum: 0, maximum: MAX_MARKUP_BPS })
  @IsInt()
  @Min(0)
  @Max(MAX_MARKUP_BPS)
  markup_bps!: number;

  @ApiProperty({
    type: [RateCardItemDto],
    description:
      'Graduated tiers. Per provider/model, both directions are required; per direction the first tier starts at 0, starts strictly increase and prices never increase.',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_VERSION_ITEMS)
  @ValidateNested({ each: true })
  @Type(() => RateCardItemDto)
  items!: RateCardItemDto[];
}
