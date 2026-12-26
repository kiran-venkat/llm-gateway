import type { Request, Response } from 'express';
import type { AuthContext } from '../../common/interfaces/auth-context.interface';
import { RateLimitService } from '../rate-limit/rate-limit.service';
import { McpServerFactory } from './mcp-server.factory';
import { McpToolRunner, toolErrorResult } from './mcp-tool-runner.service';
import { McpService, jsonRpcError, summarizeBody } from './mcp.service';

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
  let rateLimited: jest.Mock;
  let create: jest.Mock;
  let svc: McpService;
  let res: {
    status: jest.Mock;
    json: jest.Mock;
    setHeader: jest.Mock;
  };

  beforeEach(() => {
    hit = jest.fn(async () => ({ allowed: false, remaining: 0 }));
    rateLimited = jest.fn(async () =>
      toolErrorResult('rate_limited', 'Rate limit exceeded.'),
    );
    create = jest.fn();
    svc = new McpService(
      { create } as unknown as McpServerFactory,
      { rateLimited } as unknown as McpToolRunner,
      { hitSlidingWindow: hit } as unknown as RateLimitService,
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

  it('counts every POST under the per-key Redis key', async () => {
    await post({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(hit).toHaveBeenCalledWith(
      'tenant:tenant-1:mcp:rl:key-1',
      60_000,
      60,
    );
    expect(create).not.toHaveBeenCalled();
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
