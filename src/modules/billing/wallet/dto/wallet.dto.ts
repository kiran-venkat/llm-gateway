import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  ENTRY_KINDS,
  EntryKind,
  MAX_MEMO_LENGTH,
} from '../../ledger/ledger.types';

/**
 * A positive credit amount: plain decimal, at most 12 integer digits (so
 * the µcr value fits a BIGINT with room for many grants) and at most 6
 * decimals (whole µcr). "> 0" is checked in WalletService.
 */
export const CREDIT_AMOUNT_PATTERN = /^(0|[1-9]\d{0,11})(\.\d{1,6})?$/;

export const MAX_LEDGER_PAGE = 100;
export const DEFAULT_LEDGER_PAGE = 20;

export class GrantCreditsDto {
  @ApiProperty({
    example: '100',
    description:
      'Credits as a decimal string, > 0, at most 6 decimal places (1 credit = 1,000,000 µcr)',
  })
  @IsString()
  @Matches(CREDIT_AMOUNT_PATTERN, {
    message:
      'amount must be a decimal string with at most 12 integer digits and 6 decimal places',
  })
  amount!: string;

  @ApiProperty({
    example: 'welcome-bonus-2026-12',
    description:
      'Unique per grant. Same key + same body → the original entry (200, replayed); same key + different body → 409.',
  })
  @IsString()
  @Length(1, 128)
  idempotency_key!: string;

  @ApiProperty({ required: false, example: 'Welcome credits' })
  @IsOptional()
  @IsString()
  @MaxLength(MAX_MEMO_LENGTH)
  memo?: string;
}

export class LedgerQueryDto {
  @ApiProperty({
    required: false,
    description: 'Opaque cursor from the previous page (next_cursor)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  cursor?: string;

  @ApiProperty({
    required: false,
    minimum: 1,
    maximum: MAX_LEDGER_PAGE,
    default: DEFAULT_LEDGER_PAGE,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_LEDGER_PAGE)
  limit?: number;

  @ApiProperty({ required: false, enum: ENTRY_KINDS })
  @IsOptional()
  @IsIn(ENTRY_KINDS)
  kind?: EntryKind;
}
