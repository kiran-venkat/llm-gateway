import { Injectable } from '@nestjs/common';
import { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { AppLoggerService } from '../../common/logger/app-logger.service';
import { AuthContext } from '../../common/interfaces/auth-context.interface';
import { RateLimitService } from '../rate-limit/rate-limit.service';
import {
  MCP_RATE_LIMIT_PER_MINUTE,
  MCP_RATE_LIMIT_WINDOW_MS,
  mcpRateLimitKey,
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

/**
 * Handles POST /mcp after AuthGuard: per-key rate limit, then a fresh
 * McpServer + StreamableHTTPServerTransport (stateless, JSON responses) for
 * this one request, closed when the response closes.
 */
@Injectable()
export class McpService {
  private readonly logger = new AppLoggerService(McpService.name);

  constructor(
    private readonly factory: McpServerFactory,
    private readonly runner: McpToolRunner,
    private readonly rateLimit: RateLimitService,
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

    // Every authenticated POST counts, per key.
    const { allowed } = await this.rateLimit.hitSlidingWindow(
      mcpRateLimitKey(auth.tenantId, auth.apiKeyId),
      MCP_RATE_LIMIT_WINDOW_MS,
      MCP_RATE_LIMIT_PER_MINUTE,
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
   * Over the limit. tools/call requests get a `rate_limited` tool error in a
   * normal JSON-RPC result (audited; the request never reaches a tool). Any
   * other method gets HTTP 429 and is not audited. A batch that mixes both
   * (not used by current clients) gets 429; its tools/calls are still audited.
   */
  private async rejectOverLimit(
    body: unknown,
    ctx: McpCallContext,
    res: Response,
  ): Promise<void> {
    const summary = summarizeBody(body);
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
    if (summary.toolCalls.length > 0 && summary.otherRequests === 0) {
      res.status(200).json(Array.isArray(body) ? replies : replies[0]);
      return;
    }
    res
      .status(429)
      .setHeader('Retry-After', String(MCP_RATE_LIMIT_WINDOW_MS / 1000))
      .json(
        jsonRpcError(
          -32000,
          `Rate limit exceeded: ${MCP_RATE_LIMIT_PER_MINUTE} MCP requests per minute per API key.`,
          summary.singleId,
        ),
      );
  }
}
