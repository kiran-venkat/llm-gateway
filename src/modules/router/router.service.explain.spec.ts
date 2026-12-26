import { ProviderConfig, RoutingRule } from '@prisma/client';
import { RouterService } from './router.service';
import { RouterRepository } from './router.repository';
import { ProviderConfigsRepository } from '../providers/provider-configs.repository';

describe('RouterService.explain / listRules', () => {
  const rule = {
    id: 'r1',
    tenantId: null,
    name: 'g',
    priority: 1,
    conditions: {},
    targetProvider: 'gemini',
    targetModel: 'm',
    isActive: true,
  } as unknown as RoutingRule;
  let repo: { findRulesForTenant: jest.Mock; findAllRulesForTenant: jest.Mock };
  let configs: { findActiveByTenant: jest.Mock };
  let svc: RouterService;

  beforeEach(() => {
    repo = {
      findRulesForTenant: jest.fn().mockResolvedValue([]),
      findAllRulesForTenant: jest.fn().mockResolvedValue([rule]),
    };
    configs = { findActiveByTenant: jest.fn().mockResolvedValue([]) };
    svc = new RouterService(
      repo as unknown as RouterRepository,
      configs as unknown as ProviderConfigsRepository,
    );
  });

  it('returns the step and rule, loading each fact at most once', async () => {
    repo.findRulesForTenant.mockResolvedValue([rule]);
    await expect(svc.explain({ model: 'gpt-4o' }, 't1')).resolves.toEqual({
      provider: 'gemini',
      model: 'm',
      step: 'rule',
      rule,
    });
    expect(repo.findRulesForTenant).toHaveBeenCalledTimes(1);
    expect(configs.findActiveByTenant).not.toHaveBeenCalled();
  });

  it('loads provider configs only for the fallback step, and returns null when none', async () => {
    await expect(svc.explain({ model: 'nope' }, 't1')).resolves.toBeNull();
    expect(configs.findActiveByTenant).toHaveBeenCalledWith('t1');
    configs.findActiveByTenant.mockResolvedValue([
      { provider: 'mock' } as ProviderConfig,
    ]);
    await expect(svc.explain({ model: 'nope' }, 't1')).resolves.toMatchObject({
      step: 'fallback',
      provider: 'mock',
    });
  });

  it('resolve() maps the decision to RoutingDecision (ruleId only for rules)', async () => {
    repo.findRulesForTenant.mockResolvedValue([rule]);
    await expect(
      svc.resolve({ model: 'gpt-4o', messages: [], tenantId: 't1' }, 't1'),
    ).resolves.toEqual({ provider: 'gemini', model: 'm', ruleId: 'r1' });
    repo.findRulesForTenant.mockResolvedValue([]);
    const plain = await svc.resolve(
      { model: 'gpt-4o', messages: [], tenantId: 't1' },
      't1',
    );
    expect(plain).toEqual({ provider: 'openai', model: 'gpt-4o' });
    expect('ruleId' in plain).toBe(false);
  });

  it('listRules: active query by default, all rules with includeInactive', async () => {
    await svc.listRules('t1', false);
    expect(repo.findRulesForTenant).toHaveBeenCalledWith('t1');
    await expect(svc.listRules('t1', true)).resolves.toEqual([rule]);
    expect(repo.findAllRulesForTenant).toHaveBeenCalledWith('t1');
  });
});
