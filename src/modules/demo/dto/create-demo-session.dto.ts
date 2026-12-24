import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class CreateDemoSessionDto {
  @ApiProperty({
    description:
      'The token from the Cloudflare Turnstile widget (single use, valid 300 s).',
    example: '0.zrSnRHO7h0HwSjSCU8oyzbjEtD8p...',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  turnstileToken!: string;
}

export interface DemoSessionLimits {
  /** Requests per minute for the demo tenant. */
  rpm: number;
  /** Tokens per minute (estimated prompt tokens). */
  tpm: number;
  /** max_tokens is clamped to this. */
  maxTokens: number;
  /** The only models the demo key may call. */
  models: string[];
}

export interface DemoSessionResponse {
  /** Raw API key, shown once (only its SHA-256 is stored). */
  apiKey: string;
  tenantId: string;
  /** ISO 8601; the key stops working after this. */
  expiresAt: string;
  /** Prepaid credits granted, decimal string. */
  credits: string;
  limits: DemoSessionLimits;
}
