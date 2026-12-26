import { Injectable } from '@nestjs/common';
import { InjectRedis } from '@nestjs-modules/ioredis';
import { Request, Response } from 'express';
import { Redis } from 'ioredis';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { AppLoggerService } from '../../common/logger/app-logger.service';
import { AuthContext } from '../../common/interfaces/auth-context.interface';
import { RateLimitService } from '../rate-limit/rate-limit.service';
import {
  MCP_AUDIT_CEILING_FACTOR,
  MCP_MAX_BATCH_MESSAGES,
  MCP_RATE_LIMIT_PER_MINUTE,
  MCP_RATE_LIMIT_WINDOW_MS,
  mcpRateLimitKey,
  mcpRateLimitOverflowKey,
  mcpRateLimitWarnKey,
} from './mcp.constants';
import { McpServerFactory } from './mcp-server.factory';
import { McpCallContext, McpToolRunner } from './mcp-tool-runner.service';

/** JSON-RPC error body, used where the SDK transport is not involved. */
export function jsonRpcError(
  code: number,
  message: string,
  id: string | number | null = null,
): {
  jsonrpc: '2.0';
  error: { code: number; message: string };
  id: string | number | null;
} {
  return { jsonrpc: '2.0', error: { code, message }, id };
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A JSON-RPC request (has a method and an id; notifications have no id). */
function isRequest(m: unknown): m is JsonObject & { method: string } {
  return (
    isObject(m) &&
    typeof m['method'] === 'string' &&
    (typeof m['id'] === 'string' || typeof m['id'] === 'number')
  );
}

function isToolCall(m: unknown): m is JsonObject & { method: 'tools/call' } {
  return isRequest(m) && m['method'] === 'tools/call';
}

/**
 * A tools/call request whose params the SDK rejects before any handler runs
 * (params missing, `name` not a string, `arguments` not an object): it would
 * get an unaudited JSON-RPC protocol error, so McpService answers it itself.
 */
export function isMalformedToolCall(m: unknown): boolean {
  return isToolCall(m) && !CallToolRequestSchema.safeParse(m).success;
}

/** What the rate-limit path needs to know about a POST body. */
export interface McpBodySummary {
  /** tools/call requests: id, tool name (undefined if missing) and arguments. */
  toolCalls: Array<{
    id: string | number;
    name: string | undefined;
    args: unknown;
  }>;
  /** Requests other than tools/call (initialize, tools/list, ping, …). */
  otherRequests: number;
  /** The id of a single (non-batch) request, for a JSON-RPC error reply. */
  singleId: string | number | null;
}

function toolCallSummary(m: JsonObject): McpBodySummary['toolCalls'][number] {
  const params = isObject(m['params']) ? m['params'] : {};
  return {
    id: m['id'] as string | number,
    name: typeof params['name'] === 'string' ? params['name'] : undefined,
    args: params['arguments'],
  };
}

export function summarizeBody(body: unknown): McpBodySummary {
  const messages = Array.isArray(body) ? body : [body];
  const requests = messages.filter(isRequest);
  const toolCalls = requests.filter(isToolCall).map(toolCallSummary);
  const single = !Array.isArray(body) && isRequest(body) ? body : null;
  return {
    toolCalls,
    otherRequests: requests.length - toolCalls.length,
    singleId: single ? (single['id'] as string | number) : null,
  };
}

/** Slots a POST takes in the per-key window: one per JSON-RPC message. */
export function messageCost(body: unknown): number {
  return Array.isArray(body) ? Math.max(1, body.length) : 1;
}

const WINDOW_SECONDS = MCP_RATE_LIMIT_WINDOW_MS / 1000;

/**
 * Handles POST /mcp after AuthGuard: batch cap, per-key rate limit (every
 * message counts), then a fresh McpServer + StreamableHTTPServerTransport
 * (stateless, JSON responses) for this one request, closed when the
 * response closes.
 */
@Injectable()
export class McpService {
  private readonly logger = new AppLoggerService(McpService.name);

  constructor(
    private readonly factory: McpServerFactory,
    private readonly runner: McpToolRunner,
    private readonly rateLimit: RateLimitService,
    @InjectRedis() private readonly redis: Redis,
  ) {}

  async handlePost(
    req: Request,
    res: Response,
    auth: AuthContext,
  ): Promise<void> {
    const body: unknown = req.body;
    const ctx: McpCallContext = {
      tenantId: auth.tenantId,
      apiKeyId: auth.apiKeyId,
      isDemo: auth.isDemo === true,
      requestId: req.requestId ?? null,
    };

    const limitKey = mcpRateLimitKey(auth.tenantId, auth.apiKeyId);

    // An oversized batch is refused before anything runs: HTTP 400, not
    // audited, and it still costs 1 against the key's limit.
    if (Array.isArray(body) && body.length > MCP_MAX_BATCH_MESSAGES) {
      await this.rateLimit.hitSlidingWindow(
        limitKey,
        MCP_RATE_LIMIT_WINDOW_MS,
        MCP_RATE_LIMIT_PER_MINUTE,
        1,
      );
      res
        .status(400)
        .json(
          jsonRpcError(
            -32600,
            `Invalid Request: a batch may hold at most ${MCP_MAX_BATCH_MESSAGES} messages.`,
          ),
        );
      return;
    }

    // Every message counts, per key: a batch of n costs n (all or nothing).
    const { allowed } = await this.rateLimit.hitSlidingWindow(
      limitKey,
      MCP_RATE_LIMIT_WINDOW_MS,
      MCP_RATE_LIMIT_PER_MINUTE,
      messageCost(body),
    );
    if (!allowed) {
      await this.rejectOverLimit(body, ctx, res);
      return;
    }
    if (await this.answerMalformedToolCalls(body, ctx, res)) return;

    const server = this.factory.create(ctx);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err: unknown) {
      this.logger.error('MCP request failed', {
        requestId: ctx.requestId ?? undefined,
        tenantId: auth.tenantId,
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) {
        res.status(500).json(jsonRpcError(-32603, 'Internal server error'));
      }
    }
  }

  /**
   * Every authenticated tools/call is audited, including those the SDK would
   * reject as a protocol error before our tools/call handler runs (params
   * missing, `name` not a string, `arguments` not an object). Each such call
   * gets an audited `invalid_input` row. A single request is answered here
   * with an `invalid_input` tool error (returns true); in a batch (not used
   * by current clients) the SDK still answers it with its protocol error.
   */
  private async answerMalformedToolCalls(
    body: unknown,
    ctx: McpCallContext,
    res: Response,
  ): Promise<boolean> {
    const messages = Array.isArray(body) ? body : [body];
    const malformed = messages.filter(isMalformedToolCall) as JsonObject[];
    if (malformed.length === 0) return false;
    const replies = [];
    for (const call of malformed.map(toolCallSummary)) {
      const result = await this.runner.runMalformed(call.name, call.args, ctx);
      replies.push({ jsonrpc: '2.0' as const, id: call.id, result });
    }
    if (Array.isArray(body)) return false;
    res.status(200).json(replies[0]);
    return true;
  }

  /**
   * Over the limit. tools/call messages get a `rate_limited` tool error in a
   * normal JSON-RPC result (audited; they never reach a tool), but only up to
   * the audit ceiling: per key per window, at most
   * limit × (MCP_AUDIT_CEILING_FACTOR − 1) more tools/call messages are
   * audited (61–120 a minute). Past that ceiling, and for any other method,
   * the POST gets HTTP 429 with no audit row. A batch that mixes tools/calls
   * with other requests (not used by current clients) gets 429; its
   * tools/calls are still audited while under the ceiling.
   */
  private async rejectOverLimit(
    body: unknown,
    ctx: McpCallContext,
    res: Response,
  ): Promise<void> {
    const summary = summarizeBody(body);
    if (summary.toolCalls.length === 0) {
      this.tooManyRequests(res, summary.singleId);
      return;
    }

    const band = await this.rateLimit.hitSlidingWindow(
      mcpRateLimitOverflowKey(ctx.tenantId, ctx.apiKeyId),
      MCP_RATE_LIMIT_WINDOW_MS,
      MCP_RATE_LIMIT_PER_MINUTE * (MCP_AUDIT_CEILING_FACTOR - 1),
      summary.toolCalls.length,
    );
    if (!band.allowed) {
      await this.warnCeilingOncePerWindow(ctx);
      this.tooManyRequests(res, summary.singleId);
      return;
    }

    this.logger.warn('MCP rate limit exceeded', {
      requestId: ctx.requestId ?? undefined,
      tenantId: ctx.tenantId,
      apiKeyId: ctx.apiKeyId,
    });
    const replies = [];
    for (const call of summary.toolCalls) {
      const result = await this.runner.rateLimited(call.name, call.args, ctx);
      replies.push({ jsonrpc: '2.0' as const, id: call.id, result });
    }
    if (summary.otherRequests === 0) {
      res.status(200).json(Array.isArray(body) ? replies : replies[0]);
      return;
    }
    this.tooManyRequests(res, summary.singleId);
  }

  private tooManyRequests(res: Response, id: string | number | null): void {
    res
      .status(429)
      .setHeader('Retry-After', String(WINDOW_SECONDS))
      .json(
        jsonRpcError(
          -32000,
          `Rate limit exceeded: ${MCP_RATE_LIMIT_PER_MINUTE} MCP messages per minute per API key.`,
          id,
        ),
      );
  }

  /**
   * One warning per key per window once the audit ceiling is passed
   * (SET NX on tenant:{id}:mcp:rlwarn:{apiKeyId}), so a flood cannot flood
   * the logs either. A Redis error here only skips the log line.
   */
  private async warnCeilingOncePerWindow(ctx: McpCallContext): Promise<void> {
    let first: string | null = null;
    try {
      first = await this.redis.set(
        mcpRateLimitWarnKey(ctx.tenantId, ctx.apiKeyId),
        '1',
        'EX',
        WINDOW_SECONDS,
        'NX',
      );
    } catch {
      return;
    }
    if (first === null) return;
    this.logger.warn(
      'MCP audit ceiling reached: further over-limit requests from this key get HTTP 429 without an audit row until the window passes',
      {
        requestId: ctx.requestId ?? undefined,
        tenantId: ctx.tenantId,
        apiKeyId: ctx.apiKeyId,
      },
    );
  }
}
