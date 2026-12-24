import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { AppConfigService, DemoConfig } from '../../config/config.service';
import { AppLoggerService } from '../../common/logger/app-logger.service';
import { ApiKeysService } from '../api-keys/api-keys.service';
import { ProviderConfigsService } from '../providers/provider-configs.service';
import { TenantsService } from '../tenants/tenants.service';
import { WalletService } from '../billing/wallet/wallet.service';
import { formatCredits, parseCredits } from '../billing/credits.util';
import { DemoRepository } from './demo.repository';
import { DemoSessionResponse } from './dto/create-demo-session.dto';
import { hashIp, secondsUntilNextUtcDay, utcDayStart } from './demo-ip.util';
import { TurnstileClient } from './turnstile.client';

/**
 * Public demo sessions (DEMO_MODE). Each visitor who passes Turnstile and the
 * daily caps gets a NEW demo tenant, provisioned through the same services an
 * operator would use:
 *   tenant + ledger      TenantsService.create (isDemo)
 *   provider key         ProviderConfigsService.upsert (AES-256-GCM, like any key)
 *   rate limits          the provider config's rateLimitRpm / rateLimitTpm
 *   credits              WalletService.grant (a normal grant journal entry)
 *   API key              ApiKeysService.generate with expires_at
 * Model allowlist and the max_tokens cap are enforced on the gateway path by
 * DemoLimitsGuard; DemoCleanupJob purges the tenant after DEMO_RETENTION_HOURS.
 */
@Injectable()
export class DemoService {
  private readonly logger = new AppLoggerService(DemoService.name);

  constructor(
    private readonly config: AppConfigService,
    private readonly turnstile: TurnstileClient,
    private readonly repo: DemoRepository,
    private readonly tenants: TenantsService,
    private readonly providerConfigs: ProviderConfigsService,
    private readonly wallet: WalletService,
    private readonly apiKeys: ApiKeysService,
  ) {}

  /** DEMO_MODE off: the endpoint does not exist. */
  assertEnabled(): void {
    if (!this.config.getDemoConfig().enabled) {
      throw new NotFoundException('Cannot POST /api/v1/demo/session');
    }
  }

  async createSession(
    turnstileToken: string,
    ip: string,
    now: Date = new Date(),
  ): Promise<DemoSessionResponse> {
    this.assertEnabled();
    const cfg = this.config.getDemoConfig();

    if (!cfg.sessionsEnabled) {
      throw new ServiceUnavailableException({
        error: 'demo_disabled',
        message: 'The live demo is paused right now. Please try again later.',
      });
    }

    // Bot check first, so failed challenges never use up a slot.
    const verdict = await this.turnstile.verify(turnstileToken, ip);
    if (!verdict.success) {
      if (verdict.unavailable) {
        throw new ServiceUnavailableException({
          error: 'bot_check_unavailable',
          message: 'The bot check could not be completed. Please try again.',
        });
      }
      throw new ForbiddenException({
        error: 'bot_check_failed',
        message: 'The bot check failed. Reload the page and try again.',
        error_codes: verdict.errorCodes,
      });
    }

    const claim = await this.repo.claimSessionSlot(
      hashIp(ip, cfg.ipSalt),
      utcDayStart(now),
      { perIpPerDay: cfg.sessionsPerIpPerDay, perDay: cfg.sessionsPerDay },
    );
    if (!claim.ok) {
      throw new HttpException(
        {
          error:
            claim.reason === 'ip_limit' ? 'demo_ip_limit' : 'demo_daily_limit',
          message:
            claim.reason === 'ip_limit'
              ? `You have used today's ${cfg.sessionsPerIpPerDay} demo sessions. They reset at 00:00 UTC.`
              : 'Today’s demo sessions are all used. They reset at 00:00 UTC.',
          retry_after_ms: secondsUntilNextUtcDay(now) * 1000,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const created: { tenantId?: string } = {};
    try {
      const session = await this.provision(cfg, now, created);
      await this.repo.attachTenant(claim.sessionId, session.tenantId);
      this.logger.log('Demo session created', { tenantId: session.tenantId });
      return session;
    } catch (err: unknown) {
      // Our failure, not the visitor's: undo what exists and give the slot back.
      await this.undo(claim.sessionId, created.tenantId);
      throw err;
    }
  }

  private async provision(
    cfg: DemoConfig,
    now: Date,
    /** Filled in as soon as the tenant exists, for rollback. */
    created: { tenantId?: string },
  ): Promise<DemoSessionResponse> {
    const shortId = randomBytes(5).toString('hex');
    const tenant = await this.tenants.create(
      { name: `Demo ${shortId}`, slug: `demo-${shortId}`, plan: 'demo' },
      { isDemo: true },
    );
    created.tenantId = tenant.id;

    await this.repo.setDefaultMaxTokens(tenant.id, cfg.maxTokens);
    await this.providerConfigs.upsert(tenant.id, {
      provider: cfg.provider,
      api_key: cfg.providerApiKey,
      rate_limit_rpm: cfg.rpm,
      rate_limit_tpm: cfg.tpm,
    });
    const credits = formatCredits(parseCredits(cfg.creditGrant));
    await this.wallet.grant(tenant.id, {
      amount: cfg.creditGrant,
      idempotency_key: `demo:${tenant.id}`,
      memo: 'Public demo credits',
    });
    const expiresAt = new Date(now.getTime() + cfg.keyTtlMinutes * 60_000);
    const key = await this.apiKeys.generate(tenant.id, {
      name: 'Public demo key',
      expires_at: expiresAt.toISOString(),
    });

    return {
      apiKey: key.key,
      tenantId: tenant.id,
      expiresAt: expiresAt.toISOString(),
      credits,
      limits: {
        rpm: cfg.rpm,
        tpm: cfg.tpm,
        maxTokens: cfg.maxTokens,
        models: cfg.allowedModels,
      },
    };
  }

  private async undo(sessionId: string, tenantId?: string): Promise<void> {
    try {
      if (tenantId !== undefined) await this.repo.purgeTenant(tenantId);
      await this.repo.releaseSlot(sessionId);
    } catch (err: unknown) {
      // The cleanup job purges the tenant later; the slot stays used.
      this.logger.error('Demo session rollback failed', err);
    }
  }
}
