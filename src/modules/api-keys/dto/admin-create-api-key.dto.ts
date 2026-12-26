import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsOptional,
  IsUUID,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { API_KEY_SCOPES } from '../../mcp/mcp.constants';
import { CreateApiKeyDto } from './create-api-key.dto';

export class AdminCreateApiKeyDto extends CreateApiKeyDto {
  @ApiProperty({
    example: '32142ec5-691a-4ab2-9797-cdb8e8fbff58',
    description: 'UUID of the tenant to create this key for.',
  })
  @IsUUID()
  tenant_id: string;

  @ApiProperty({
    required: false,
    isArray: true,
    enum: API_KEY_SCOPES,
    example: ['budget:write'],
    description:
      "Extra permissions. 'budget:write' lets the key change the monthly budget through the MCP set_budget tool. Default: none. Set only at creation.",
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(API_KEY_SCOPES.length)
  @IsIn(API_KEY_SCOPES, { each: true })
  scopes?: string[];
}
