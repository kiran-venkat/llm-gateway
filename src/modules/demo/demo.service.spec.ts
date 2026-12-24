import {
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Tenant } from '@prisma/client';
import { AppConfigService, DemoConfig } from '../../config/config.service';
import { ApiKeysService } from '../api-keys/api-keys.service';
import { ProviderConfigsService } from '../providers/provider-configs.service';
import { TenantsService } from '../tenants/tenants.service';
import { WalletService } from '../billing/wallet/wallet.service';
import { DemoRepository } from './demo.repository';
import { DemoService } from './demo.service';
import { TurnstileClient, TurnstileResult } from './turnstile.client';
import { hashIp } from './demo-ip.util';

const NOW = new Date('2026-12-24T10:00:00.000Z');
const TENANT_ID = '11111111-2222-3333-4444-555555555555';

const BASE_CONFIG: DemoConfig = {
  enabled: true,
  sessionsEnabled: true,
  provider: 'gemini',
  providerApiKey: 'AIza-platform-key',
  turnstileSecretKey: 'secret',
  ipSalt: 'salt-0123456789abcdef',
  allowedModels: ['gemini-3.5-flash-lite'],
  rpm: 5,
  tpm: 20_000,
  maxTokens: 512,
  creditGrant: '10',
  keyTtlMinutes: 30,
  sessionsPerIpPerDay: 3,
  sessionsPerDay: 100,
  retentionHours: 24,
};

const PASS: TurnstileResult = {
  success: true,
  errorCodes: [],
  unavailable: false,
};

function setup(overrides: Partial<DemoConfig> = {}) {
  const cfg = { ...BASE_CONFIG, ...overrides };
  const config = { getDemoConfig: () => cfg } as unknown as AppConfigService;
  const turnstile = { verify: jest.fn().mockResolvedValue(PASS) };
  const repo = {
    claimSessionSlot: jest
      .fn()
      .mockResolvedValue({ ok: true, sessionId: 'session-1' }),
    attachTenant: jest.fn().mockResolvedValue(undefined),
    releaseSlot: jest.fn().mockResolvedValue(undefined),
    setDefaultMaxTokens: jest.fn().mockResolvedValue(undefined),
    purgeTenant: jest.fn().mockResolvedValue(true),
  };
  const tenants = {
    create: jest.fn().mockResolvedValue({ id: TENANT_ID } as Tenant),
  };
  const providerConfigs = { upsert: jest.fn().mockResolvedValue({}) };
  const wallet = { grant: jest.fn().mockResolvedValue({}) };
  const apiKeys = {
    generate: jest.fn().mockResolvedValue({ key: 'lgk_raw_demo_key' }),
  };
  const service = new DemoService(
    config,
    turnstile as unknown as TurnstileClient,
    repo as unknown as DemoRepository,
    tenants as unknown as TenantsService,
    providerConfigs as unknown as ProviderConfigsService,
    wallet as unknown as WalletService,
    apiKeys as unknown as ApiKeysService,
  );
  return {
    service,
    turnstile,
    repo,
    tenants,
    providerConfigs,
    wallet,
    apiKeys,
  };
}

async function errorOf(p: Promise<unknown>): Promise<HttpException> {
  try {
    await p;
  } catch (err) {
    return err as HttpException;
  }
  throw new Error('expected a rejection');
}

describe('DemoService.createSession', () => {
  it('is a 404 when DEMO_MODE is off', async () => {
    const { service, turnstile } = setup({ enabled: false });
    await expect(service.createSession('tok', '1.2.3.4', NOW)).rejects.toThrow(
      NotFoundException,
    );
    expect(turnstile.verify).not.toHaveBeenCalled();
  });

  it('kill switch: 503 demo_disabled before the bot check or any DB work', async () => {
    const { service, turnstile, repo } = setup({ sessionsEnabled: false });
    const err = await errorOf(service.createSession('tok', '1.2.3.4', NOW));
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getResponse()).toMatchObject({ error: 'demo_disabled' });
    expect(turnstile.verify).not.toHaveBeenCalled();
    expect(repo.claimSessionSlot).not.toHaveBeenCalled();
  });

  it('403 bot_check_failed, and no slot is used', async () => {
    const { service, turnstile, repo } = setup();
    turnstile.verify.mockResolvedValue({
      success: false,
      errorCodes: ['invalid-input-response'],
      unavailable: false,
    });
    const err = await errorOf(service.createSession('tok', '1.2.3.4', NOW));
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toMatchObject({
      error: 'bot_check_failed',
      error_codes: ['invalid-input-response'],
    });
    expect(repo.claimSessionSlot).not.toHaveBeenCalled();
  });

  it('503 bot_check_unavailable when Cloudflare cannot be reached', async () => {
    const { service, turnstile } = setup();
    turnstile.verify.mockResolvedValue({
      success: false,
      errorCodes: ['network-error'],
      unavailable: true,
    });
    const err = await errorOf(service.createSession('tok', '1.2.3.4', NOW));
    expect(err.getStatus()).toBe(503);
    expect(err.getResponse()).toMatchObject({ error: 'bot_check_unavailable' });
  });

  it('claims a slot with the salted IP hash, today (UTC) and the caps', async () => {
    const { service, repo, turnstile } = setup();
    await service.createSession('tok', '203.0.113.7', NOW);
    expect(turnstile.verify).toHaveBeenCalledWith('tok', '203.0.113.7');
    expect(repo.claimSessionSlot).toHaveBeenCalledWith(
      hashIp('203.0.113.7', BASE_CONFIG.ipSalt),
      new Date('2026-12-24T00:00:00.000Z'),
      { perIpPerDay: 3, perDay: 100 },
    );
  });

  it.each([
    ['ip_limit', 'demo_ip_limit'],
    ['daily_limit', 'demo_daily_limit'],
  ])('429 %s → %s with retry until 00:00 UTC', async (reason, code) => {
    const { service, repo, tenants } = setup();
    repo.claimSessionSlot.mockResolvedValue({ ok: false, reason });
    const err = await errorOf(service.createSession('tok', '1.2.3.4', NOW));
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse()).toMatchObject({
      error: code,
      retry_after_ms: 14 * 3600 * 1000,
    });
    expect(tenants.create).not.toHaveBeenCalled();
  });

  it('provisions a demo tenant through the normal services', async () => {
    const { service, repo, tenants, providerConfigs, wallet, apiKeys } =
      setup();

    const session = await service.createSession('tok', '1.2.3.4', NOW);

    const [tenantDto, tenantOpts] = tenants.create.mock.calls[0] as [
      { name: string; slug: string; plan: string },
      { isDemo: boolean },
    ];
    expect(tenantDto.slug).toMatch(/^demo-[0-9a-f]{10}$/);
    expect(tenantDto.plan).toBe('demo');
    expect(tenantOpts).toEqual({ isDemo: true });

    expect(repo.setDefaultMaxTokens).toHaveBeenCalledWith(TENANT_ID, 512);
    // The platform key goes through ProviderConfigsService.upsert, which
    // encrypts it (AES-256-GCM) exactly like any tenant's key.
    expect(providerConfigs.upsert).toHaveBeenCalledWith(TENANT_ID, {
      provider: 'gemini',
      api_key: 'AIza-platform-key',
      rate_limit_rpm: 5,
      rate_limit_tpm: 20_000,
    });
    expect(wallet.grant).toHaveBeenCalledWith(TENANT_ID, {
      amount: '10',
      idempotency_key: `demo:${TENANT_ID}`,
      memo: 'Public demo credits',
    });
    expect(apiKeys.generate).toHaveBeenCalledWith(TENANT_ID, {
      name: 'Public demo key',
      expires_at: '2026-12-24T10:30:00.000Z',
    });
    expect(repo.attachTenant).toHaveBeenCalledWith('session-1', TENANT_ID);

    expect(session).toEqual({
      apiKey: 'lgk_raw_demo_key',
      tenantId: TENANT_ID,
      expiresAt: '2026-12-24T10:30:00.000Z',
      credits: '10.000000',
      limits: {
        rpm: 5,
        tpm: 20_000,
        maxTokens: 512,
        models: ['gemini-3.5-flash-lite'],
      },
    });
  });

  it('honours DEMO_KEY_TTL_MINUTES', async () => {
    const { service } = setup({ keyTtlMinutes: 5 });
    const session = await service.createSession('tok', '1.2.3.4', NOW);
    expect(session.expiresAt).toBe('2026-12-24T10:05:00.000Z');
  });

  it('rolls back on a provisioning failure: purge tenant, release slot, rethrow', async () => {
    const { service, repo, wallet } = setup();
    wallet.grant.mockRejectedValue(new Error('ledger down'));

    await expect(service.createSession('tok', '1.2.3.4', NOW)).rejects.toThrow(
      'ledger down',
    );
    expect(repo.purgeTenant).toHaveBeenCalledWith(TENANT_ID);
    expect(repo.releaseSlot).toHaveBeenCalledWith('session-1');
    expect(repo.attachTenant).not.toHaveBeenCalled();
  });

  it('releases the slot without a purge when the tenant was never created', async () => {
    const { service, repo, tenants } = setup();
    tenants.create.mockRejectedValue(new Error('db down'));
    await expect(service.createSession('tok', '1.2.3.4', NOW)).rejects.toThrow(
      'db down',
    );
    expect(repo.purgeTenant).not.toHaveBeenCalled();
    expect(repo.releaseSlot).toHaveBeenCalledWith('session-1');
  });
});
