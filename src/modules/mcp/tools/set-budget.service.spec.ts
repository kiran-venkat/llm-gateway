import { performance } from 'perf_hooks';
import type { Redis } from 'ioredis';
import { AppConfigService } from '../../../config/config.service';
import { ApiKeysRepository } from '../../api-keys/api-keys.repository';
import {
  BudgetCheckerService,
  BudgetSnapshot,
} from '../../usage/budget-checker.service';
import { BudgetFlagService } from '../../usage/budget-flag.service';
import { McpToolError } from '../mcp-errors';
import { McpRepository } from '../mcp.repository';
import { AuditTicket, McpCallContext } from '../mcp-tool-runner.service';
import { signConfirmToken } from '../utils/confirm-token.util';
import { SetBudgetService, canWriteBudget } from './set-budget.service';

const SECRET = 'unit-test-confirm-secret-0123456789abcdef';
const TENANT = '11111111-1111-4111-8111-111111111111';
const KEY = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-15T12:00:00Z');
const NOW_S = Math.floor(NOW.getTime() / 1000);

const CTX: McpCallContext = {
  tenantId: TENANT,
  apiKeyId: KEY,
  isDemo: false,
  requestId: 'req-1',
};

function makeTicket(): AuditTicket {
  return new AuditTicket(
    {
      tenantId: TENANT,
      apiKeyId: KEY,
      requestId: 'req-1',
      tool: 'set_budget',
      args: { monthlyBudgetUsd: 50 },
    },
    performance.now(),
  );
}

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toBeInstanceOf(McpToolError);
  await p.catch((e: McpToolError) => expect(e.code).toBe(code));
}

describe('canWriteBudget', () => {
  it('needs the scope and a non-demo tenant', () => {
    expect(canWriteBudget({ isDemo: false }, ['budget:write'])).toBe(true);
    expect(canWriteBudget({ isDemo: false }, [])).toBe(false);
    expect(canWriteBudget({ isDemo: false }, null)).toBe(false);
    expect(canWriteBudget({ isDemo: true }, ['budget:write'])).toBe(false);
  });
});

describe('SetBudgetService', () => {
  let secret: string | undefined;
  let keyRow: { isActive: boolean; scopes: string[] } | null;
  let snapshot: BudgetSnapshot;
  let nonces: Set<string>;
  let casResult: boolean;
  let apiKeys: { findById: jest.Mock };
  let checker: { getBudgetSnapshot: jest.Mock };
  let flag: { refresh: jest.Mock };
  let repo: { compareAndSetBudget: jest.Mock };
  let redis: { set: jest.Mock };
  let svc: SetBudgetService;

  beforeEach(() => {
    secret = SECRET;
    keyRow = { isActive: true, scopes: ['budget:write'] };
    snapshot = {
      monthlyBudgetUsd: 100,
      monthToDateSpendUsd: 45,
      pct: 45,
      status: 'ok',
    };
    nonces = new Set();
    casResult = true;
    apiKeys = { findById: jest.fn(async () => keyRow) };
    checker = { getBudgetSnapshot: jest.fn(async () => snapshot) };
    flag = { refresh: jest.fn(async () => undefined) };
    repo = { compareAndSetBudget: jest.fn(async () => casResult) };
    redis = {
      set: jest.fn(async (key: string) => {
        if (nonces.has(key)) return null;
        nonces.add(key);
        return 'OK';
      }),
    };
    const config = { getMcpConfirmSecret: () => secret };
    svc = new SetBudgetService(
      config as unknown as AppConfigService,
      apiKeys as unknown as ApiKeysRepository,
      checker as unknown as BudgetCheckerService,
      flag as unknown as BudgetFlagService,
      repo as unknown as McpRepository,
      redis as unknown as Redis,
    );
  });

  function token(
    overrides: Partial<{
      tenantId: string;
      apiKeyId: string;
      proposed: number | null;
      previous: number | null;
      exp: number;
    }> = {},
    withSecret = SECRET,
  ): string {
    return signConfirmToken(
      {
        v: 1,
        tenantId: TENANT,
        apiKeyId: KEY,
        proposed: 50,
        previous: 100,
        nonce: '33333333-3333-4333-8333-333333333333',
        exp: NOW_S + 300,
        ...overrides,
      },
      withSecret,
    );
  }

  describe('permission', () => {
    it('demo tenant → forbidden before any DB read', async () => {
      await expectCode(
        svc.run(
          { monthlyBudgetUsd: 50 },
          { ...CTX, isDemo: true },
          makeTicket(),
          NOW,
        ),
        'forbidden',
      );
      expect(apiKeys.findById).not.toHaveBeenCalled();
    });

    it('reads scopes fresh, scoped by tenant', async () => {
      await svc.run({ monthlyBudgetUsd: 50 }, CTX, makeTicket(), NOW);
      expect(apiKeys.findById).toHaveBeenCalledWith(TENANT, KEY);
    });

    it.each([
      ['missing key', null],
      ['revoked key', { isActive: false, scopes: ['budget:write'] }],
      ['no scope', { isActive: true, scopes: [] }],
    ])('%s → forbidden', async (_label, row) => {
      keyRow = row;
      await expectCode(
        svc.run({ monthlyBudgetUsd: 50 }, CTX, makeTicket(), NOW),
        'forbidden',
      );
    });

    it('forbidden wins over writes_disabled', async () => {
      keyRow = { isActive: true, scopes: [] };
      secret = undefined;
      await expectCode(
        svc.run({ monthlyBudgetUsd: 50 }, CTX, makeTicket(), NOW),
        'forbidden',
      );
    });

    it('no secret → writes_disabled', async () => {
      secret = undefined;
      await expectCode(
        svc.run({ monthlyBudgetUsd: 50 }, CTX, makeTicket(), NOW),
        'writes_disabled',
      );
    });
  });

  describe('dry run', () => {
    it('returns a token bound to the snapshot and writes nothing', async () => {
      const out = await svc.run(
        { monthlyBudgetUsd: 50 },
        CTX,
        makeTicket(),
        NOW,
      );
      expect(out).toMatchObject({
        applied: false,
        currentMonthlyBudgetUsd: 100,
        proposedMonthlyBudgetUsd: 50,
        monthToDateSpendUsd: 45,
        projectedStatus: 'warning',
        expiresAt: new Date((NOW_S + 300) * 1000).toISOString(),
      });
      expect(typeof out.confirmToken).toBe('string');
      expect(repo.compareAndSetBudget).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();

      const payload = JSON.parse(
        Buffer.from(
          String(out.confirmToken).split('.')[0],
          'base64url',
        ).toString('utf8'),
      ) as Record<string, unknown>;
      expect(payload).toMatchObject({
        v: 1,
        tenantId: TENANT,
        apiKeyId: KEY,
        proposed: 50,
        previous: 100,
        exp: NOW_S + 300,
      });
    });

    it.each([
      [40, 'exceeded'],
      [100, 'ok'],
      [null, 'no_budget'],
    ])('proposed %p → projectedStatus %s', async (proposed, status) => {
      const out = await svc.run(
        { monthlyBudgetUsd: proposed },
        CTX,
        makeTicket(),
        NOW,
      );
      expect(out.projectedStatus).toBe(status);
    });

    it('two dry runs give different nonces', async () => {
      const a = await svc.run({ monthlyBudgetUsd: 50 }, CTX, makeTicket(), NOW);
      const b = await svc.run({ monthlyBudgetUsd: 50 }, CTX, makeTicket(), NOW);
      expect(a.confirmToken).not.toBe(b.confirmToken);
    });
  });

  describe('apply', () => {
    it('happy path: CAS with the audit row, markCommitted, flag refresh', async () => {
      const ticket = makeTicket();
      const out = await svc.run(
        { monthlyBudgetUsd: 50, confirmToken: token() },
        CTX,
        ticket,
        NOW,
      );
      expect(out).toEqual({
        applied: true,
        previousMonthlyBudgetUsd: 100,
        currentMonthlyBudgetUsd: 50,
        auditId: ticket.id,
      });
      expect(redis.set).toHaveBeenCalledWith(
        `tenant:${TENANT}:mcp:confirm:33333333-3333-4333-8333-333333333333`,
        '1',
        'EX',
        600,
        'NX',
      );
      expect(repo.compareAndSetBudget).toHaveBeenCalledWith({
        tenantId: TENANT,
        previous: 100,
        proposed: 50,
        audit: expect.objectContaining({
          id: ticket.id,
          outcome: 'ok',
          errorCode: null,
          tool: 'set_budget',
        }),
      });
      expect(ticket.isCommitted).toBe(true);
      expect(flag.refresh).toHaveBeenCalledWith(TENANT);
    });

    it('null clears the budget', async () => {
      const out = await svc.run(
        { monthlyBudgetUsd: null, confirmToken: token({ proposed: null }) },
        CTX,
        makeTicket(),
        NOW,
      );
      expect(out).toMatchObject({
        applied: true,
        currentMonthlyBudgetUsd: null,
      });
    });

    it.each([
      [
        'wrong secret',
        () => token({}, 'another-secret-0123456789abcdef-xyz'),
        'confirm_invalid',
      ],
      ['garbage', () => 'not-a-token', 'confirm_invalid'],
      [
        'other tenant',
        () => token({ tenantId: '44444444-4444-4444-8444-444444444444' }),
        'confirm_invalid',
      ],
      [
        'other key',
        () => token({ apiKeyId: '44444444-4444-4444-8444-444444444444' }),
        'confirm_invalid',
      ],
      ['other value', () => token({ proposed: 51 }), 'confirm_invalid'],
      ['expired', () => token({ exp: NOW_S }), 'confirm_expired'],
    ])('%s → rejected, nothing written', async (_label, make, code) => {
      const ticket = makeTicket();
      await expectCode(
        svc.run(
          { monthlyBudgetUsd: 50, confirmToken: make() },
          CTX,
          ticket,
          NOW,
        ),
        code,
      );
      expect(redis.set).not.toHaveBeenCalled();
      expect(repo.compareAndSetBudget).not.toHaveBeenCalled();
      expect(ticket.isCommitted).toBe(false);
    });

    it('replay → confirm_replayed, CAS not attempted twice', async () => {
      const t = token();
      await svc.run(
        { monthlyBudgetUsd: 50, confirmToken: t },
        CTX,
        makeTicket(),
        NOW,
      );
      await expectCode(
        svc.run(
          { monthlyBudgetUsd: 50, confirmToken: t },
          CTX,
          makeTicket(),
          NOW,
        ),
        'confirm_replayed',
      );
      expect(repo.compareAndSetBudget).toHaveBeenCalledTimes(1);
    });

    it('CAS miss → budget_changed, not committed, no flag refresh', async () => {
      casResult = false;
      const ticket = makeTicket();
      await expectCode(
        svc.run(
          { monthlyBudgetUsd: 50, confirmToken: token() },
          CTX,
          ticket,
          NOW,
        ),
        'budget_changed',
      );
      expect(ticket.isCommitted).toBe(false);
      expect(flag.refresh).not.toHaveBeenCalled();
    });

    it('flag refresh failure is logged, the call still succeeds', async () => {
      flag.refresh.mockRejectedValueOnce(new Error('redis down'));
      const out = await svc.run(
        { monthlyBudgetUsd: 50, confirmToken: token() },
        CTX,
        makeTicket(),
        NOW,
      );
      expect(out.applied).toBe(true);
    });

    it('scope revoked between dry run and confirm → forbidden', async () => {
      const t = token();
      keyRow = { isActive: true, scopes: [] };
      await expectCode(
        svc.run(
          { monthlyBudgetUsd: 50, confirmToken: t },
          CTX,
          makeTicket(),
          NOW,
        ),
        'forbidden',
      );
      expect(redis.set).not.toHaveBeenCalled();
    });
  });
});
