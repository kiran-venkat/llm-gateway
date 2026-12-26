import { RoutingRule } from '@prisma/client';
import {
  decideRoute,
  matchesRuleConditions,
  RouteInputs,
} from './route-decision';

function rule(overrides: Partial<RoutingRule>): RoutingRule {
  return {
    id: 'r1',
    tenantId: 't1',
    name: 'rule',
    priority: 100,
    conditions: {},
    targetProvider: 'gemini',
    targetModel: 'gemini-2.0-flash-001',
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

const input = (o: Partial<RouteInputs> = {}): RouteInputs => ({
  model: 'gpt-4o',
  ...o,
});

describe('decideRoute (pure router decision)', () => {
  it('header: x-provider wins without needing any fact', () => {
    expect(decideRoute(input({ xProvider: 'anthropic' }), {})).toEqual({
      kind: 'decided',
      decision: {
        provider: 'anthropic',
        model: 'gpt-4o',
        step: 'header',
        rule: null,
      },
    });
  });

  it('an empty x-provider is ignored (falsy), as before', () => {
    expect(decideRoute(input({ xProvider: '' }), {})).toEqual({
      kind: 'need',
      fact: 'rules',
    });
  });

  it('asks for rules before evaluating step 2', () => {
    expect(decideRoute(input(), {})).toEqual({ kind: 'need', fact: 'rules' });
  });

  it('rule: first matching rule in the given order, with the rule returned', () => {
    const skipped = rule({ id: 'a', conditions: { tag: 'other' } });
    const hit = rule({
      id: 'b',
      conditions: { model_pattern: 'gpt-*' },
      targetProvider: 'openai',
      targetModel: 'gpt-4o-mini',
    });
    const later = rule({ id: 'c' });
    const out = decideRoute(input(), { rules: [skipped, hit, later] });
    expect(out).toEqual({
      kind: 'decided',
      decision: {
        provider: 'openai',
        model: 'gpt-4o-mini',
        step: 'rule',
        rule: hit,
      },
    });
  });

  it('exact_model, then model_prefix, without needing provider configs', () => {
    expect(decideRoute(input(), { rules: [] })).toMatchObject({
      decision: { provider: 'openai', step: 'exact_model' },
    });
    expect(
      decideRoute(input({ model: 'claude-3-new' }), { rules: [] }),
    ).toMatchObject({
      decision: {
        provider: 'anthropic',
        model: 'claude-3-new',
        step: 'model_prefix',
      },
    });
  });

  it('fallback: asks for active providers, then uses the first', () => {
    const i = input({ model: 'unknown-model' });
    expect(decideRoute(i, { rules: [] })).toEqual({
      kind: 'need',
      fact: 'activeProviders',
    });
    expect(
      decideRoute(i, { rules: [], activeProviders: ['mock', 'openai'] }),
    ).toEqual({
      kind: 'decided',
      decision: {
        provider: 'mock',
        model: 'unknown-model',
        step: 'fallback',
        rule: null,
      },
    });
  });

  it('none when nothing resolves', () => {
    expect(
      decideRoute(input({ model: 'unknown-model' }), {
        rules: [],
        activeProviders: [],
      }),
    ).toEqual({ kind: 'none' });
  });
});

describe('matchesRuleConditions', () => {
  it('null, non-object and empty conditions match everything', () => {
    expect(matchesRuleConditions(input(), null)).toBe(true);
    expect(matchesRuleConditions(input(), 'x')).toBe(true);
    expect(matchesRuleConditions(input(), {})).toBe(true);
  });

  it('tag and model_pattern use AND logic', () => {
    const c = { tag: 'cheap', model_pattern: 'gpt-*' };
    expect(matchesRuleConditions(input({ xTag: 'cheap' }), c)).toBe(true);
    expect(matchesRuleConditions(input({ xTag: 'pricey' }), c)).toBe(false);
    expect(
      matchesRuleConditions(input({ model: 'claude-x', xTag: 'cheap' }), c),
    ).toBe(false);
  });

  it('token conditions fail when maxTokens is absent', () => {
    expect(matchesRuleConditions(input(), { max_tokens_gt: 10 })).toBe(false);
    expect(
      matchesRuleConditions(input({ maxTokens: 11 }), { max_tokens_gt: 10 }),
    ).toBe(true);
    expect(
      matchesRuleConditions(input({ maxTokens: 9 }), { max_tokens_lt: 10 }),
    ).toBe(true);
    expect(
      matchesRuleConditions(input({ maxTokens: 10 }), { max_tokens_lt: 10 }),
    ).toBe(false);
  });
});
