import type { Request, Response } from 'express';
import type { Redis } from 'ioredis';
import { AppLoggerService } from '../../common/logger/app-logger.service';
import type { AuthContext } from '../../common/interfaces/auth-context.interface';
import { RateLimitService } from '../rate-limit/rate-limit.service';
import { McpServerFactory } from './mcp-server.factory';
import { McpToolRunner, toolErrorResult } from './mcp-tool-runner.service';
import {
  McpService,
  isMalformedToolCall,
  jsonRpcError,
  messageCost,
  summarizeBody,
} from './mcp.service';

describe('summarizeBody', () => {
  it('single tools/call', () => {
    expect(
      summarizeBody({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'check_budget', arguments: { a: 1 } },
      }),
    ).toEqual({
      toolCalls: [{ id: 7, name: 'check_budget', args: { a: 1 } }],
      otherRequests: 0,
      singleId: 7,
    });
  });

  it('tools/call without a name or params', () => {
    expect(
      summarizeBody({ jsonrpc: '2.0', id: 'x', method: 'tools/call' }),
    ).toEqual({
      toolCalls: [{ id: 'x', name: undefined, args: undefined }],
      otherRequests: 0,
      singleId: 'x',
    });
    expect(
      summarizeBody({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 42 },
      }).toolCalls[0].name,
    ).toBeUndefined();
  });

  it('other requests, notifications and junk', () => {
    expect(
      summarizeBody({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    ).toEqual({ toolCalls: [], otherRequests: 1, singleId: 1 });
    expect(
      summarizeBody({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    ).toEqual({ toolCalls: [], otherRequests: 0, singleId: null });
    expect(summarizeBody(undefined)).toEqual({
      toolCalls: [],
      otherRequests: 0,
      singleId: null,
    });
    expect(summarizeBody('nonsense')).toEqual({
      toolCalls: [],
      otherRequests: 0,
      singleId: null,
    });
  });

  it('batch: counts both kinds, no single id', () => {
    const s = summarizeBody([
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a' } },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/cancelled' },
    ]);
    expect(s.toolCalls).toHaveLength(1);
    expect(s.otherRequests).toBe(1);
    expect(s.singleId).toBeNull();
  });
});

describe('jsonRpcError', () => {
  it('defaults id to null', () => {
    expect(jsonRpcError(-32000, 'nope')).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'nope' },
      id: null,
    });
  });
});

describe('McpService over the rate limit', () => {
  const auth = {
    tenantId: 'tenant-1',
    apiKeyId: 'key-1',
    isDemo: false,
  } as unknown as AuthContext;

  let hit: jest.Mock;
  let bandAllowed: boolean;
  let rateLimited: jest.Mock;
  let create: jest.Mock;
  let redisSet: jest.Mock;
  let warn: jest.SpyInstance;
  let svc: McpService;
  let res: {
    status: jest.Mock;
    json: jest.Mock;
    setHeader: jest.Mock;
  };

  beforeEach(() => {
    bandAllowed = true;
    // The per-key window is full; the audit band follows `bandAllowed`.
    hit = jest.fn(async (key: string) => ({
      allowed: key.includes(':mcp:rlover:') ? bandAllowed : false,
      remaining: 0,
    }));
    rateLimited = jest.fn(async () =>
      toolErrorResult('rate_limited', 'Rate limit exceeded.'),
    );
    create = jest.fn();
    redisSet = jest.fn().mockResolvedValueOnce('OK').mockResolvedValue(null);
    warn = jest
      .spyOn(AppLoggerService.prototype, 'warn')
      .mockImplementation(() => undefined);
    svc = new McpService(
      { create } as unknown as McpServerFactory,
      { rateLimited } as unknown as McpToolRunner,
      { hitSlidingWindow: hit } as unknown as RateLimitService,
      { set: redisSet } as unknown as Redis,
    );
    res = {
      status: jest.fn(() => res),
      json: jest.fn(() => res),
      setHeader: jest.fn(() => res),
    };
  });

  function post(body: unknown): Promise<void> {
    const req = { body, requestId: 'req-9' } as unknown as Request;
    return svc.handlePost(req, res as unknown as Response, auth);
  }

  afterEach(() => warn.mockRestore());

  it('counts every message under the per-key Redis key', async () => {
    await post({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(hit).toHaveBeenCalledWith(
      'tenant:tenant-1:mcp:rl:key-1',
      60_000,
      60,
      1,
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('other method over the limit → 429 without touching the audit band', async () => {
    await post({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(hit).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(429);
  });

  it('tools/calls in the audit band take one slot each in tenant:{id}:mcp:rlover:{key}', async () => {
    await post([
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'b' } },
    ]);
    expect(hit).toHaveBeenLastCalledWith(
      'tenant:tenant-1:mcp:rlover:key-1',
      60_000,
      60,
      2,
    );
    expect(rateLimited).toHaveBeenCalledTimes(2);
  });

  it('past the audit ceiling → 429, no audit row, one warning per window', async () => {
    bandAllowed = false;
    const call = (id: number) => ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'check_budget', arguments: {} },
    });
    await post(call(121));
    await post(call(122));
    expect(rateLimited).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenNthCalledWith(1, 429);
    expect(res.status).toHaveBeenNthCalledWith(2, 429);
    expect(res.json).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 122, error: expect.anything() }),
    );
    expect(redisSet).toHaveBeenCalledWith(
      'tenant:tenant-1:mcp:rlwarn:key-1',
      '1',
      'EX',
      60,
      'NX',
    );
    const ceilingWarnings = warn.mock.calls.filter(([msg]) =>
      String(msg).includes('audit ceiling'),
    );
    expect(ceilingWarnings).toHaveLength(1);
  });

  it('past the ceiling, a Redis error on the warning key still answers 429', async () => {
    bandAllowed = false;
    redisSet.mockReset().mockRejectedValue(new Error('redis down'));
    await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'check_budget' },
    });
    expect(res.status).toHaveBeenCalledWith(429);
  });

  it('tools/call → 200 with an audited rate_limited tool error', async () => {
    await post({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'check_budget', arguments: {} },
    });
    expect(rateLimited).toHaveBeenCalledWith(
      'check_budget',
      {},
      expect.objectContaining({
        tenantId: 'tenant-1',
        apiKeyId: 'key-1',
        requestId: 'req-9',
      }),
    );
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      jsonrpc: '2.0',
      id: 5,
      result: expect.objectContaining({ isError: true }),
    });
  });

  it('batch of tools/calls → array of results', async () => {
    await post([
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call' },
    ]);
    expect(rateLimited).toHaveBeenNthCalledWith(
      2,
      undefined,
      undefined,
      expect.anything(),
    );
    const sent = res.json.mock.calls[0][0] as unknown[];
    expect(sent).toHaveLength(2);
  });

  it('other method → 429 + Retry-After, not audited', async () => {
    await post({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(rateLimited).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '60');
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 3,
        error: expect.objectContaining({ code: -32000 }),
      }),
    );
  });

  it('mixed batch → 429, its tools/calls still audited', async () => {
    await post([
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a' } },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
    ]);
    expect(rateLimited).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(429);
  });
});

describe('isMalformedToolCall', () => {
  const call = (params?: unknown) => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    ...(params !== undefined && { params }),
  });

  it('flags tools/call requests the SDK would reject before our handler', () => {
    expect(isMalformedToolCall(call())).toBe(true);
    expect(isMalformedToolCall(call({}))).toBe(true);
    expect(isMalformedToolCall(call({ name: 42 }))).toBe(true);
    expect(isMalformedToolCall(call({ name: 'a', arguments: [1] }))).toBe(true);
    expect(isMalformedToolCall(call({ name: 'a', arguments: 'x' }))).toBe(true);
    expect(isMalformedToolCall(call({ name: 'a', arguments: null }))).toBe(
      true,
    );
  });

  it('leaves well-formed calls (even with bad tool input) and other messages alone', () => {
    expect(isMalformedToolCall(call({ name: 'a' }))).toBe(false);
    expect(
      isMalformedToolCall(call({ name: 'a', arguments: { tenantId: 'x' } })),
    ).toBe(false);
    expect(
      isMalformedToolCall({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    ).toBe(false);
    // A notification (no id) is not a request: the SDK never answers it.
    expect(isMalformedToolCall({ jsonrpc: '2.0', method: 'tools/call' })).toBe(
      false,
    );
  });
});

describe('McpService under the rate limit', () => {
  const auth = {
    tenantId: 'tenant-1',
    apiKeyId: 'key-1',
    isDemo: false,
  } as unknown as AuthContext;

  let runMalformed: jest.Mock;
  let connect: jest.Mock;
  let hit: jest.Mock;
  let svc: McpService;
  let res: {
    status: jest.Mock;
    json: jest.Mock;
    on: jest.Mock;
    headersSent: boolean;
  };

  beforeEach(() => {
    runMalformed = jest.fn(async () =>
      toolErrorResult('invalid_input', 'Invalid tools/call.'),
    );
    connect = jest.fn(async () => {
      throw new Error('sdk reached');
    });
    hit = jest.fn(async () => ({ allowed: true, remaining: 59 }));
    svc = new McpService(
      {
        create: jest.fn(() => ({ connect, close: jest.fn(async () => {}) })),
      } as unknown as McpServerFactory,
      { runMalformed } as unknown as McpToolRunner,
      { hitSlidingWindow: hit } as unknown as RateLimitService,
      { set: jest.fn() } as unknown as Redis,
    );
    res = {
      status: jest.fn(() => res),
      json: jest.fn(() => res),
      on: jest.fn(() => res),
      headersSent: false,
    };
  });

  function post(body: unknown): Promise<void> {
    const req = { body, requestId: 'req-9' } as unknown as Request;
    return svc.handlePost(req, res as unknown as Response, auth);
  }

  const toolCall = (id: number) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'check_budget', arguments: {} },
  });

  it('a batch of 10 tools/calls costs 10 against the per-key limit', async () => {
    await post(Array.from({ length: 10 }, (_, i) => toolCall(i + 1)));
    expect(hit).toHaveBeenCalledWith(
      'tenant:tenant-1:mcp:rl:key-1',
      60_000,
      60,
      10,
    );
    expect(connect).toHaveBeenCalled();
  });

  it('a batch of 11 → HTTP 400 JSON-RPC error, costs 1, never audited or served', async () => {
    await post(Array.from({ length: 11 }, (_, i) => toolCall(i + 1)));
    expect(hit).toHaveBeenCalledTimes(1);
    expect(hit).toHaveBeenCalledWith(
      'tenant:tenant-1:mcp:rl:key-1',
      60_000,
      60,
      1,
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: expect.stringMatching(/at most 10/) },
    });
    expect(runMalformed).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it('answers a malformed single tools/call itself: audited invalid_input, SDK not reached', async () => {
    await post({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'check_budget', arguments: [1] },
    });
    expect(runMalformed).toHaveBeenCalledWith(
      'check_budget',
      [1],
      expect.objectContaining({ tenantId: 'tenant-1', requestId: 'req-9' }),
    );
    expect(connect).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      jsonrpc: '2.0',
      id: 4,
      result: expect.objectContaining({ isError: true }),
    });
  });

  it('a well-formed tools/call goes to the SDK unaudited here', async () => {
    await post({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'check_budget', arguments: {} },
    });
    expect(runMalformed).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalled();
  });

  it('in a batch, audits the malformed call and leaves the reply to the SDK', async () => {
    await post([
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
    ]);
    expect(runMalformed).toHaveBeenCalledTimes(1);
    expect(runMalformed).toHaveBeenCalledWith(
      undefined,
      undefined,
      expect.anything(),
    );
    expect(connect).toHaveBeenCalled();
  });
});

describe('messageCost', () => {
  it('one slot per JSON-RPC message, at least one', () => {
    expect(messageCost({ jsonrpc: '2.0', id: 1, method: 'ping' })).toBe(1);
    expect(messageCost([{}, {}, {}])).toBe(3);
    expect(messageCost([])).toBe(1);
    expect(messageCost(undefined)).toBe(1);
  });
});
