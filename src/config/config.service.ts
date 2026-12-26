import { Injectable } from '@nestjs/common';
import { ConfigService as NestConfigService } from '@nestjs/config';

type NodeEnv = 'development' | 'production' | 'test';

/** Public demo settings (src/modules/demo), all from DEMO_* variables. */
export interface DemoConfig {
  /** DEMO_MODE: the session endpoint exists only when true. */
  enabled: boolean;
  /** DEMO_SESSIONS_ENABLED: kill switch for new sessions. */
  sessionsEnabled: boolean;
  provider: 'gemini' | 'mock';
  /** The platform key stored (encrypted) on every demo tenant. */
  providerApiKey: string;
  turnstileSecretKey: string;
  ipSalt: string;
  allowedModels: string[];
  rpm: number;
  tpm: number;
  maxTokens: number;
  /** Credits as a decimal string. */
  creditGrant: string;
  keyTtlMinutes: number;
  sessionsPerIpPerDay: number;
  sessionsPerDay: number;
  retentionHours: number;
}

/** The mock provider's dummy "key" (no secret), used when DEMO_PROVIDER=mock. */
const MOCK_PROVIDER_KEY = 'mock-provider-dummy-key';

/** Split a comma-separated list, trimming and dropping empty entries. */
export function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

/**
 * Typed wrapper around NestJS ConfigService.
 *
 * All environment access goes through these getters — no raw string keys
 * scattered across the codebase. Because the Joi schema has already validated
 * every value at startup, the non-null assertions here are safe.
 */
@Injectable()
export class AppConfigService {
  constructor(private readonly config: NestConfigService) {}

  getNodeEnv(): NodeEnv {
    return this.config.get<NodeEnv>('NODE_ENV') as NodeEnv;
  }

  getPort(): number {
    return this.config.get<number>('PORT', { infer: true }) as number;
  }

  getDatabaseUrl(): string {
    return this.config.getOrThrow<string>('DATABASE_URL');
  }

  getRedisUrl(): string {
    return this.config.getOrThrow<string>('REDIS_URL');
  }

  /**
   * Returns the encryption key as a 32-byte Buffer ready for AES-256-GCM use.
   * The hex string is validated to be exactly 64 chars by the Joi schema,
   * so Buffer.from(..., 'hex') will always produce exactly 32 bytes here.
   */
  getEncryptionKey(): Buffer {
    const hex = this.config.getOrThrow<string>('ENCRYPTION_KEY');
    return Buffer.from(hex, 'hex');
  }

  getAdminSecret(): string {
    return this.config.getOrThrow<string>('ADMIN_SECRET');
  }

  /** USD per credit as a decimal string (validated by Joi; default 0.001). */
  getUsdPerCredit(): string {
    return this.config.get<string>('USD_PER_CREDIT') ?? '0.001';
  }

  /** Seconds a reservation stays held before the sweeper expires it (default 900). */
  getReservationTtlSeconds(): number {
    return this.config.get<number>('RESERVATION_TTL_SECONDS') ?? 900;
  }

  /** CORS_ORIGIN as a list (default: the Vite dev server). */
  getCorsOrigins(): string[] {
    const origins = splitList(this.config.get<string>('CORS_ORIGIN'));
    return origins.length > 0 ? origins : ['http://localhost:5173'];
  }

  /** TRUST_PROXY_HOPS (default 0: trust no proxy). */
  getTrustProxyHops(): number {
    return this.num('TRUST_PROXY_HOPS', 0);
  }

  /** Every DEMO_* setting, with the Joi defaults applied. */
  getDemoConfig(): DemoConfig {
    const provider =
      this.config.get<string>('DEMO_PROVIDER') === 'mock' ? 'mock' : 'gemini';
    return {
      enabled: this.bool('DEMO_MODE', false),
      sessionsEnabled: this.bool('DEMO_SESSIONS_ENABLED', true),
      provider,
      providerApiKey:
        provider === 'mock'
          ? MOCK_PROVIDER_KEY
          : (this.config.get<string>('DEMO_GEMINI_API_KEY') ?? ''),
      turnstileSecretKey: this.config.get<string>('TURNSTILE_SECRET_KEY') ?? '',
      ipSalt: this.config.get<string>('DEMO_IP_SALT') ?? '',
      allowedModels: splitList(
        this.config.get<string>('DEMO_ALLOWED_MODELS') ??
          'gemini-3.5-flash-lite',
      ),
      rpm: this.num('DEMO_RPM', 5),
      tpm: this.num('DEMO_TPM', 20_000),
      maxTokens: this.num('DEMO_MAX_TOKENS', 512),
      creditGrant: this.config.get<string>('DEMO_CREDIT_GRANT') ?? '10',
      keyTtlMinutes: this.num('DEMO_KEY_TTL_MINUTES', 30),
      sessionsPerIpPerDay: this.num('DEMO_SESSIONS_PER_IP_PER_DAY', 3),
      sessionsPerDay: this.num('DEMO_SESSIONS_PER_DAY', 100),
      retentionHours: this.num('DEMO_RETENTION_HOURS', 24),
    };
  }

  // Joi converts booleans and numbers, but accept the raw string as well so
  // the result does not depend on which source ConfigService resolves first.
  private bool(key: string, fallback: boolean): boolean {
    const value = this.config.get<boolean | string>(key);
    if (value === undefined || value === '') return fallback;
    return value === true || value === 'true';
  }

  private num(key: string, fallback: number): number {
    const value = this.config.get<number | string>(key);
    if (value === undefined || value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  /**
   * MCP_CONFIRM_SECRET (HMAC key for MCP set_budget confirm tokens), or
   * undefined when unset or empty: MCP budget writes are then disabled.
   */
  getMcpConfirmSecret(): string | undefined {
    const value = this.config.get<string>('MCP_CONFIRM_SECRET');
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }

  /** True only outside production (enforced by the Joi schema). */
  isMockProviderEnabled(): boolean {
    // Joi converts 'true' to a boolean; accept the raw string as well so the
    // result does not depend on which source ConfigService resolves first.
    const value = this.config.get<boolean | string>('MOCK_PROVIDER_ENABLED');
    return value === true || value === 'true';
  }
}
