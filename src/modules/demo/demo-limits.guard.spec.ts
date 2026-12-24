import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { AppConfigService, DemoConfig } from '../../config/config.service';
import { AuthContext } from '../../common/interfaces/auth-context.interface';
import { DemoLimitsGuard } from './demo-limits.guard';

const DEMO_CONFIG = {
  provider: 'gemini',
  allowedModels: ['gemini-3.5-flash-lite'],
  maxTokens: 512,
} as DemoConfig;

interface FakeReq {
  tenant?: AuthContext;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

function run(req: FakeReq): boolean {
  const config = {
    getDemoConfig: () => DEMO_CONFIG,
  } as unknown as AppConfigService;
  const guard = new DemoLimitsGuard(config);
  return guard.canActivate({
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext);
}

const demoTenant: AuthContext = {
  tenantId: 't-demo',
  apiKeyId: 'k',
  plan: 'demo',
  isDemo: true,
};
const realTenant: AuthContext = { tenantId: 't', apiKeyId: 'k', plan: 'pro' };

describe('DemoLimitsGuard', () => {
  it('leaves a normal tenant untouched, whatever the model or max_tokens', () => {
    const body = { model: 'gpt-4o', max_tokens: 100_000 };
    expect(run({ tenant: realTenant, body, headers: {} })).toBe(true);
    expect(body).toEqual({ model: 'gpt-4o', max_tokens: 100_000 });
  });

  it('refuses a model outside the demo allowlist', () => {
    const req = {
      tenant: demoTenant,
      body: { model: 'claude-haiku-4-5-20251001' },
      headers: {},
    };
    expect(() => run(req)).toThrow(ForbiddenException);
    try {
      run(req);
    } catch (err) {
      expect((err as ForbiddenException).getResponse()).toMatchObject({
        error: 'model_not_allowed',
        allowed_models: ['gemini-3.5-flash-lite'],
      });
    }
  });

  it('refuses a missing model', () => {
    expect(() => run({ tenant: demoTenant, body: {}, headers: {} })).toThrow(
      ForbiddenException,
    );
  });

  it('refuses an X-Provider other than the demo provider', () => {
    expect(() =>
      run({
        tenant: demoTenant,
        body: { model: 'gemini-3.5-flash-lite' },
        headers: { 'x-provider': 'openai' },
      }),
    ).toThrow(ForbiddenException);
    expect(
      run({
        tenant: demoTenant,
        body: { model: 'gemini-3.5-flash-lite' },
        headers: { 'x-provider': 'gemini' },
      }),
    ).toBe(true);
  });

  it('clamps max_tokens above the cap to DEMO_MAX_TOKENS', () => {
    const req = {
      tenant: demoTenant,
      body: { model: 'gemini-3.5-flash-lite', max_tokens: 4096 },
      headers: {},
    };
    expect(run(req)).toBe(true);
    expect(req.body.max_tokens).toBe(512);
  });

  it('sets max_tokens to the cap when absent or null', () => {
    const absent = {
      tenant: demoTenant,
      body: { model: 'gemini-3.5-flash-lite' } as Record<string, unknown>,
      headers: {},
    };
    run(absent);
    expect(absent.body.max_tokens).toBe(512);

    const nulled = {
      tenant: demoTenant,
      body: { model: 'gemini-3.5-flash-lite', max_tokens: null },
      headers: {},
    };
    run(nulled);
    expect(nulled.body.max_tokens).toBe(512);
  });

  it('keeps a smaller max_tokens, and leaves non-numbers to validation', () => {
    const small = {
      tenant: demoTenant,
      body: { model: 'gemini-3.5-flash-lite', max_tokens: 64 },
      headers: {},
    };
    run(small);
    expect(small.body.max_tokens).toBe(64);

    const text = {
      tenant: demoTenant,
      body: { model: 'gemini-3.5-flash-lite', max_tokens: 'lots' },
      headers: {},
    };
    run(text);
    expect(text.body.max_tokens).toBe('lots');
  });
});
