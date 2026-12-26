import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { performance } from 'perf_hooks';
import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { AppLoggerService } from '../../common/logger/app-logger.service';
import {
  AUDIT_REQUEST_ID_MAX_LENGTH,
  AUDIT_TOOL_NAME_MAX_LENGTH,
} from './mcp.constants';
import { McpErrorCode, McpToolError } from './mcp-errors';
import { McpAuditRow, McpRepository } from './mcp.repository';
import { redactArgs } from './utils/redact.util';

/** Who is calling, from AuthContext only (never from tool arguments). */
export interface McpCallContext {
  tenantId: string;
  apiKeyId: string;
  isDemo: boolean;
  /** X-Request-Id of the HTTP request (client-supplied or generated). */
  requestId: string | null;
}

/**
 * One audit row in the making. The runner writes it after the handler
 * returns, unless the handler committed it itself (set_budget's apply step
 * inserts it inside the budget transaction and calls markCommitted()).
 */
export class AuditTicket {
  readonly id = randomUUID();
  private committed = false;

  constructor(
    private readonly base: Omit<
      McpAuditRow,
      'id' | 'outcome' | 'errorCode' | 'durationMs'
    >,
    private readonly startedAt: number,
  ) {}

  elapsedMs(): number {
    return Math.max(0, Math.round(performance.now() - this.startedAt));
  }

  okRow(): McpAuditRow {
    return {
      ...this.base,
      id: this.id,
      outcome: 'ok',
      errorCode: null,
      durationMs: this.elapsedMs(),
    };
  }

  errorRow(code: McpErrorCode): McpAuditRow {
    return {
      ...this.base,
      id: this.id,
      outcome: 'error',
      errorCode: code,
      durationMs: this.elapsedMs(),
    };
  }

  markCommitted(): void {
    this.committed = true;
  }

  get isCommitted(): boolean {
    return this.committed;
  }
}

export interface ToolSpec<I, O> {
  name: string;
  /** Strict zod object; validated here so failures are audited invalid_input. */
  input: z.ZodType<I>;
  output: z.ZodType<O>;
  /** Short human-readable text content for a successful result. */
  summarize(output: O): string;
}

export type ToolHandler<I, O> = (
  input: I,
  ctx: McpCallContext,
  ticket: AuditTicket,
) => Promise<O>;

const INTERNAL_MESSAGE = 'Internal error. Try again later.';

/**
 * Tool error result: isError with ONE text item holding
 * `{"error":{"code","message"}}`, and no structuredContent. (The SDK Client
 * validates any structuredContent against the tool's outputSchema, error
 * results included, so an error object there would make callTool throw.)
 */
export function toolErrorResult(
  code: McpErrorCode,
  message: string,
): CallToolResult {
  return {
    isError: true,
    content: [
      { type: 'text', text: JSON.stringify({ error: { code, message } }) },
    ],
  };
}

/** Human-readable zod issues, e.g. `monthlyBudgetUsd: Too big` / `Unrecognized key: "tenantId"`. */
export function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) =>
      issue.path.length > 0
        ? `${issue.path.join('.')}: ${issue.message}`
        : issue.message,
    )
    .join('; ');
}

/**
 * The wrapper every tool call goes through:
 *   rate limit → strict input validation → handler → output validation,
 * timed, with exactly one mcp_tool_calls row per call, and domain errors
 * mapped to the contract's codes. Audit is fail-closed: if the row cannot be
 * written, the call returns internal_error (the result is discarded).
 */
@Injectable()
export class McpToolRunner {
  private readonly logger = new AppLoggerService(McpToolRunner.name);

  constructor(private readonly repo: McpRepository) {}

  private ticket(
    tool: string,
    rawArgs: unknown,
    ctx: McpCallContext,
  ): AuditTicket {
    return new AuditTicket(
      {
        tenantId: ctx.tenantId,
        apiKeyId: ctx.apiKeyId,
        requestId: ctx.requestId?.slice(0, AUDIT_REQUEST_ID_MAX_LENGTH) ?? null,
        tool: tool.slice(0, AUDIT_TOOL_NAME_MAX_LENGTH),
        args: redactArgs(rawArgs),
      },
      performance.now(),
    );
  }

  async run<I, O>(
    spec: ToolSpec<I, O>,
    rawArgs: unknown,
    ctx: McpCallContext,
    handler: ToolHandler<I, O>,
  ): Promise<CallToolResult> {
    const ticket = this.ticket(spec.name, rawArgs, ctx);

    let output: O;
    try {
      const parsed = spec.input.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        throw new McpToolError('invalid_input', describeIssues(parsed.error));
      }
      const result = await handler(parsed.data, ctx, ticket);
      const checked = spec.output.safeParse(result);
      if (!checked.success) {
        this.logger.error('MCP tool output failed its schema', {
          tool: spec.name,
          requestId: ctx.requestId ?? undefined,
          issues: describeIssues(checked.error),
        });
        throw new McpToolError('internal_error', INTERNAL_MESSAGE);
      }
      output = checked.data;
    } catch (err: unknown) {
      return this.fail(err, ticket, spec.name, ctx);
    }

    if (!ticket.isCommitted) {
      try {
        await this.repo.insertAudit(ticket.okRow());
      } catch (err: unknown) {
        this.logAuditFailure(err, spec.name, ctx);
        return toolErrorResult('internal_error', INTERNAL_MESSAGE);
      }
    }
    return {
      content: [{ type: 'text', text: spec.summarize(output) }],
      structuredContent: output as Record<string, unknown>,
    };
  }

  /** A tools/call for a name we do not serve: audited, then invalid_input. */
  async runUnknown(
    tool: string,
    rawArgs: unknown,
    ctx: McpCallContext,
  ): Promise<CallToolResult> {
    const name = tool.slice(0, AUDIT_TOOL_NAME_MAX_LENGTH);
    return this.fail(
      new McpToolError('invalid_input', `Unknown tool '${name}'.`),
      this.ticket(tool, rawArgs, ctx),
      tool,
      ctx,
    );
  }

  /**
   * A tools/call whose params are not even a valid tools/call (params
   * missing, `name` not a string, `arguments` not an object), which the SDK
   * would reject before any tool runs: audited as invalid_input under its
   * name ('unknown' if missing), then returned as an invalid_input tool error.
   */
  async runMalformed(
    tool: string | undefined,
    rawArgs: unknown,
    ctx: McpCallContext,
  ): Promise<CallToolResult> {
    const name = tool === undefined || tool === '' ? 'unknown' : tool;
    return this.fail(
      new McpToolError(
        'invalid_input',
        'Invalid tools/call: params.name must be a string and params.arguments, when present, a JSON object.',
      ),
      this.ticket(name, rawArgs, ctx),
      name,
      ctx,
    );
  }

  /**
   * A tools/call over the per-key rate limit (it never reaches the tool):
   * audited as rate_limited under its tool name ('unknown' if missing),
   * then returned as a rate_limited tool error.
   */
  async rateLimited(
    tool: string | undefined,
    rawArgs: unknown,
    ctx: McpCallContext,
  ): Promise<CallToolResult> {
    const name = tool === undefined || tool === '' ? 'unknown' : tool;
    return this.fail(
      new McpToolError(
        'rate_limited',
        'Too many MCP requests for this API key (60 a minute). Wait and retry.',
      ),
      this.ticket(name, rawArgs, ctx),
      name,
      ctx,
    );
  }

  private async fail(
    err: unknown,
    ticket: AuditTicket,
    tool: string,
    ctx: McpCallContext,
  ): Promise<CallToolResult> {
    let code: McpErrorCode;
    let message: string;
    if (err instanceof McpToolError) {
      code = err.code;
      message = err.message;
    } else {
      code = 'internal_error';
      message = INTERNAL_MESSAGE;
      this.logger.error('MCP tool failed', {
        tool,
        tenantId: ctx.tenantId,
        requestId: ctx.requestId ?? undefined,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
    }

    // The handler already committed this call's audit row (and its effect):
    // never write a second row for the same call.
    if (ticket.isCommitted) {
      this.logger.error('MCP tool failed after its audit row was committed', {
        tool,
        requestId: ctx.requestId ?? undefined,
        code,
      });
      return toolErrorResult(code, message);
    }

    try {
      await this.repo.insertAudit(ticket.errorRow(code));
    } catch (auditErr: unknown) {
      this.logAuditFailure(auditErr, tool, ctx);
      return toolErrorResult('internal_error', INTERNAL_MESSAGE);
    }
    return toolErrorResult(code, message);
  }

  private logAuditFailure(
    err: unknown,
    tool: string,
    ctx: McpCallContext,
  ): void {
    this.logger.error('MCP audit insert failed; failing the call closed', {
      tool,
      tenantId: ctx.tenantId,
      requestId: ctx.requestId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
