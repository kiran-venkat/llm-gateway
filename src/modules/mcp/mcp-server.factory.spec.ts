import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  MCP_INSTRUCTIONS,
  McpServerFactory,
  readPackageVersion,
} from './mcp-server.factory';
import { McpCallContext, McpToolRunner } from './mcp-tool-runner.service';
import { McpAuditRow, McpRepository } from './mcp.repository';
import { McpToolsService } from './tools/mcp-tools.service';
import { SetBudgetService } from './tools/set-budget.service';

const CTX: McpCallContext = {
  tenantId: 'tenant-A',
  apiKeyId: 'key-A',
  isDemo: false,
  requestId: 'req-A',
};

const BUDGET = {
  monthlyBudgetUsd: 100,
  monthToDateSpendUsd: 10,
  remainingUsd: 90,
  pctUsed: 10,
  status: 'ok' as const,
  periodEndsAt: '2027-01-01T00:00:00.000Z',
};

function errorOf(res: CallToolResult): { code: string; message: string } {
  expect(res.isError).toBe(true);
  expect(res.structuredContent).toBeUndefined();
  const item = res.content[0];
  if (item.type !== 'text') throw new Error('expected text');
  return (JSON.parse(item.text) as { error: { code: string; message: string } })
    .error;
}

describe('McpServerFactory (in-memory client)', () => {
  let rows: McpAuditRow[];
  let tools: { checkBudget: jest.Mock; simulateRoute: jest.Mock };
  let client: Client;

  beforeEach(async () => {
    rows = [];
    const repo = {
      insertAudit: jest.fn(async (r: McpAuditRow) => {
        rows.push(r);
      }),
    };
    tools = {
      checkBudget: jest.fn(async () => BUDGET),
      simulateRoute: jest.fn(),
    };
    const factory = new McpServerFactory(
      new McpToolRunner(repo as unknown as McpRepository),
      tools as unknown as McpToolsService,
      {} as SetBudgetService,
    );
    const server = factory.create(CTX);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    client = new Client({ name: 'unit', version: '0.0.0' });
    await client.connect(clientSide);
  });

  afterEach(async () => {
    await client.close();
  });

  it('server info and instructions', () => {
    expect(client.getServerVersion()).toMatchObject({
      name: 'llm-gateway',
      title: 'LLM Gateway',
      version: readPackageVersion(),
    });
    expect(client.getInstructions()).toBe(MCP_INSTRUCTIONS);
  });

  it('lists the six tools with strict schemas and annotations', async () => {
    const { tools: listed } = await client.listTools();
    expect(listed.map((t) => t.name)).toEqual([
      'get_usage',
      'get_cost_breakdown',
      'check_budget',
      'simulate_route',
      'list_routing_rules',
      'set_budget',
    ]);
    for (const t of listed) {
      expect(t.inputSchema).toMatchObject({
        type: 'object',
        additionalProperties: false,
      });
      expect(t.outputSchema).toMatchObject({ type: 'object' });
      if (t.name === 'set_budget') {
        expect(t.annotations).toEqual({
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        });
      } else {
        expect(t.annotations).toEqual({
          readOnlyHint: true,
          openWorldHint: false,
        });
      }
    }
  });

  it('tool calls use the tenant from the context and are audited', async () => {
    await client.listTools();
    const res = (await client.callTool({
      name: 'check_budget',
      arguments: {},
    })) as CallToolResult;
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual(BUDGET);
    expect(tools.checkBudget).toHaveBeenCalledWith('tenant-A');
    expect(rows).toEqual([
      expect.objectContaining({
        tenantId: 'tenant-A',
        apiKeyId: 'key-A',
        requestId: 'req-A',
        tool: 'check_budget',
        outcome: 'ok',
      }),
    ]);
  });

  it('an injected tenantId is invalid_input, not a cross-tenant read', async () => {
    await client.listTools();
    const res = (await client.callTool({
      name: 'check_budget',
      arguments: { tenantId: 'tenant-B' },
    })) as CallToolResult;
    expect(errorOf(res).code).toBe('invalid_input');
    expect(tools.checkBudget).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({
      outcome: 'error',
      errorCode: 'invalid_input',
      args: { tenantId: 'tenant-B' },
    });
  });

  it('missing required argument is an audited invalid_input result', async () => {
    const res = (await client.callTool({
      name: 'simulate_route',
      arguments: {},
    })) as CallToolResult;
    expect(errorOf(res).code).toBe('invalid_input');
    expect(tools.simulateRoute).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
  });

  it('unknown tool name is an audited invalid_input result', async () => {
    const res = (await client.callTool({
      name: 'drop_tables',
      arguments: {},
    })) as CallToolResult;
    expect(errorOf(res).code).toBe('invalid_input');
    expect(rows[0]).toMatchObject({ tool: 'drop_tables', outcome: 'error' });
  });
});
