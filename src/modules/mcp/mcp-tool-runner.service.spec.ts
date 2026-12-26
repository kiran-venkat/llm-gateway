import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { McpToolError } from './mcp-errors';
import { McpAuditRow, McpRepository } from './mcp.repository';
import {
  McpCallContext,
  McpToolRunner,
  ToolSpec,
  toolErrorResult,
} from './mcp-tool-runner.service';

const CTX: McpCallContext = {
  tenantId: 'tenant-1',
  apiKeyId: 'key-1',
  isDemo: false,
  requestId: 'req-1',
};

const SPEC: ToolSpec<{ n: number }, { doubled: number }> = {
  name: 'double',
  input: z.strictObject({ n: z.number() }),
  output: z.object({ doubled: z.number() }),
  summarize: (o) => `doubled: ${o.doubled}`,
};

function parseError(res: CallToolResult): { code: string; message: string } {
  expect(res.isError).toBe(true);
  expect(res.structuredContent).toBeUndefined();
  const item = res.content[0];
  if (item.type !== 'text') throw new Error('expected text');
  return (JSON.parse(item.text) as { error: { code: string; message: string } })
    .error;
}

describe('McpToolRunner', () => {
  let rows: McpAuditRow[];
  let repo: { insertAudit: jest.Mock };
  let runner: McpToolRunner;

  beforeEach(() => {
    rows = [];
    repo = {
      insertAudit: jest.fn(async (row: McpAuditRow) => {
        rows.push(row);
      }),
    };
    runner = new McpToolRunner(repo as unknown as McpRepository);
  });

  it('success: structuredContent + text, one ok audit row with redacted args', async () => {
    const res = await runner.run(SPEC, { n: 2 }, CTX, async (i) => ({
      doubled: i.n * 2,
    }));
    expect(res).toEqual({
      content: [{ type: 'text', text: 'doubled: 4' }],
      structuredContent: { doubled: 4 },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: 'tenant-1',
      apiKeyId: 'key-1',
      requestId: 'req-1',
      tool: 'double',
      args: { n: 2 },
      outcome: 'ok',
      errorCode: null,
    });
    expect(rows[0].durationMs).toBeGreaterThanOrEqual(0);
    expect(rows[0].id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('invalid input (strict): audited invalid_input, handler never called', async () => {
    const handler = jest.fn();
    const res = await runner.run(SPEC, { n: 2, tenantId: 'x' }, CTX, handler);
    expect(parseError(res).code).toBe('invalid_input');
    expect(parseError(res).message).toMatch(/tenantId/);
    expect(handler).not.toHaveBeenCalled();
    expect(rows).toEqual([
      expect.objectContaining({
        outcome: 'error',
        errorCode: 'invalid_input',
        args: { n: 2, tenantId: 'x' },
      }),
    ]);
  });

  it('missing arguments are validated as {}', async () => {
    const res = await runner.run(SPEC, undefined, CTX, jest.fn());
    expect(parseError(res).code).toBe('invalid_input');
    expect(rows[0].args).toEqual({});
  });

  it('maps McpToolError to its code', async () => {
    const res = await runner.run(SPEC, { n: 1 }, CTX, async () => {
      throw new McpToolError('no_route', 'nothing');
    });
    expect(parseError(res)).toEqual({ code: 'no_route', message: 'nothing' });
    expect(rows[0].errorCode).toBe('no_route');
  });

  it('unknown errors become internal_error without leaking details', async () => {
    const res = await runner.run(SPEC, { n: 1 }, CTX, async () => {
      throw new Error('SELECT * FROM secrets; stack at foo.ts:1');
    });
    const err = parseError(res);
    expect(err.code).toBe('internal_error');
    expect(err.message).not.toMatch(/SELECT|foo\.ts/);
    expect(rows[0].errorCode).toBe('internal_error');
  });

  it('output that breaks the schema is internal_error', async () => {
    const res = await runner.run(
      SPEC,
      { n: 1 },
      CTX,
      async () => ({ doubled: 'two' }) as unknown as { doubled: number },
    );
    expect(parseError(res).code).toBe('internal_error');
    expect(rows[0].errorCode).toBe('internal_error');
  });

  it('fails closed when the audit insert fails after a successful handler', async () => {
    repo.insertAudit.mockRejectedValueOnce(new Error('db down'));
    const res = await runner.run(SPEC, { n: 1 }, CTX, async () => ({
      doubled: 2,
    }));
    expect(parseError(res).code).toBe('internal_error');
    expect(res.structuredContent).toBeUndefined();
  });

  it('fails closed (internal_error) when the error audit insert fails too', async () => {
    repo.insertAudit.mockRejectedValue(new Error('db down'));
    const res = await runner.run(SPEC, { n: 1 }, CTX, async () => {
      throw new McpToolError('forbidden', 'no');
    });
    expect(parseError(res).code).toBe('internal_error');
  });

  it('does not write a second row when the handler committed its own', async () => {
    const res = await runner.run(
      SPEC,
      { n: 1 },
      CTX,
      async (_i, _c, ticket) => {
        ticket.markCommitted();
        return { doubled: 2 };
      },
    );
    expect(res.isError).toBeUndefined();
    expect(rows).toHaveLength(0);

    const failed = await runner.run(
      SPEC,
      { n: 1 },
      CTX,
      async (_i, _c, ticket) => {
        ticket.markCommitted();
        throw new Error('after commit');
      },
    );
    expect(parseError(failed).code).toBe('internal_error');
    expect(rows).toHaveLength(0);
  });

  it('ticket.okRow carries the ticket id (the auditId)', async () => {
    let seen: McpAuditRow | undefined;
    let id = '';
    await runner.run(SPEC, { n: 1 }, CTX, async (_i, _c, ticket) => {
      seen = ticket.okRow();
      id = ticket.id;
      return { doubled: 2 };
    });
    expect(seen?.id).toBe(id);
    expect(rows[0].id).toBe(id);
  });

  it('runUnknown audits the name (cut to 64) as invalid_input', async () => {
    const res = await runner.runUnknown('x'.repeat(80), { a: 1 }, CTX);
    expect(parseError(res).code).toBe('invalid_input');
    expect(rows[0]).toMatchObject({
      tool: 'x'.repeat(64),
      errorCode: 'invalid_input',
    });
  });

  it('runMalformed audits invalid_input under the name, or unknown', async () => {
    expect(
      parseError(await runner.runMalformed('check_budget', [1, 2], CTX)).code,
    ).toBe('invalid_input');
    await runner.runMalformed(undefined, undefined, CTX);
    expect(rows.map((r) => [r.tool, r.errorCode, r.args])).toEqual([
      ['check_budget', 'invalid_input', { value: [1, 2] }],
      ['unknown', 'invalid_input', {}],
    ]);
  });

  it('rateLimited audits rate_limited under the name, or unknown', async () => {
    expect(
      parseError(
        await runner.rateLimited('get_usage', { confirmToken: 't' }, CTX),
      ).code,
    ).toBe('rate_limited');
    await runner.rateLimited(undefined, undefined, CTX);
    expect(rows.map((r) => [r.tool, r.errorCode, r.args])).toEqual([
      ['get_usage', 'rate_limited', { confirmToken: '[redacted]' }],
      ['unknown', 'rate_limited', {}],
    ]);
  });

  it('truncates a long request id to 128 characters', async () => {
    await runner.run(
      SPEC,
      { n: 1 },
      { ...CTX, requestId: 'r'.repeat(300) },
      async () => ({ doubled: 2 }),
    );
    expect(rows[0].requestId).toBe('r'.repeat(128));
  });

  it('toolErrorResult has one JSON text item and no structuredContent', () => {
    expect(toolErrorResult('forbidden', 'no')).toEqual({
      isError: true,
      content: [
        { type: 'text', text: '{"error":{"code":"forbidden","message":"no"}}' },
      ],
    });
  });
});
