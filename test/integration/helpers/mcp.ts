import { createHmac, randomBytes } from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { Redis } from 'ioredis';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import { hashApiKey } from '../../../src/common/utils/hash.util';

/**
 * Black-box helpers for the MCP contract tests (docs/plans/mcp.md). Written
 * only from the contract: nothing here imports the MCP implementation.
 */

export const TOOL_NAMES = [
  'get_usage',
  'get_cost_breakdown',
  'check_budget',
  'simulate_route',
  'list_routing_rules',
  'set_budget',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const READ_TOOLS: ToolName[] = [
  'get_usage',
  'get_cost_breakdown',
  'check_budget',
  'simulate_route',
  'list_routing_rules',
];

export const ERROR_CODES = [
  'invalid_input',
  'forbidden',
  'writes_disabled',
  'confirm_invalid',
  'confirm_expired',
  'confirm_replayed',
  'budget_changed',
  'no_route',
  'rate_limited',
  'internal_error',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export type Json = Record<string, unknown>;

// ─── Dates ───────────────────────────────────────────────────────────────────

/** YYYY-MM-DD for the UTC day `offset` days from today (negative = past). */
export function utcDay(offset = 0): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

// ─── SDK client ──────────────────────────────────────────────────────────────

export async function connectMcp(
  baseUrl: string,
  apiKey: string,
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(
    new URL(`${baseUrl}/mcp`),
    { requestInit: { headers: { Authorization: `Bearer ${apiKey}` } } },
  );
  const client = new Client({ name: 'mcp-contract-tests', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

export interface TextItem {
  type: string;
  text?: string;
}

export type ToolOutcome =
  | { kind: 'ok'; structured: Json; text: string; raw: Json }
  | {
      kind: 'tool_error';
      code: string;
      message: string;
      text: string;
      raw: Json;
    }
  | { kind: 'protocol_error'; message: string };

function firstText(raw: Json): string {
  const content = raw['content'];
  if (!Array.isArray(content)) return '';
  const item = (content as TextItem[]).find((c) => c.type === 'text');
  return item?.text ?? '';
}

/**
 * The `{ error: { code, message } }` object a tool error carries as JSON in
 * its text content item (contract amendment: tool errors have no
 * structuredContent).
 */
export function parseToolErrorText(text: string): {
  code: string;
  message: string;
} {
  try {
    const parsed = JSON.parse(text) as Json;
    const err = (parsed?.['error'] ?? {}) as Json;
    return {
      code: String(err['code'] ?? '<no error.code in text>'),
      message: typeof err['message'] === 'string' ? err['message'] : '',
    };
  } catch {
    return { code: '<error text is not JSON>', message: '' };
  }
}

/** Turn a tools/call result (or a thrown protocol error) into one shape. */
export function classifyResult(raw: Json): ToolOutcome {
  const structured = raw['structuredContent'] as Json | undefined;
  const text = firstText(raw);
  if (raw['isError'] === true) {
    const { code, message } = parseToolErrorText(text);
    return {
      kind: 'tool_error',
      code:
        structured === undefined
          ? code
          : '<tool error must not carry structuredContent>',
      message,
      text,
      raw,
    };
  }
  return { kind: 'ok', structured: structured ?? {}, text, raw };
}

/**
 * Call a tool. Never throws for tool errors or protocol errors, so the test
 * assertion can show what came back.
 */
export async function callTool(
  client: Client,
  name: string,
  args: Json,
): Promise<ToolOutcome> {
  try {
    const raw = (await client.callTool({ name, arguments: args })) as Json;
    return classifyResult(raw);
  } catch (err: unknown) {
    return {
      kind: 'protocol_error',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export function describeOutcome(out: ToolOutcome): string {
  return JSON.stringify(out, null, 2).slice(0, 2000);
}

/** Assert a successful tool result and return its structuredContent. */
export function expectOk(out: ToolOutcome): Json {
  if (out.kind !== 'ok') {
    throw new Error(
      `expected a successful tool result, got ${describeOutcome(out)}`,
    );
  }
  if (out.text.trim().length === 0) {
    throw new Error('a successful tool result must carry a text content item');
  }
  return out.structured;
}

/** Assert a tool error with this code; returns the error message. */
export function expectToolError(out: ToolOutcome, code: ErrorCode): string {
  if (out.kind !== 'tool_error' || out.code !== code) {
    throw new Error(
      `expected tool error '${code}', got ${describeOutcome(out)}`,
    );
  }
  if (out.message.trim().length === 0) {
    throw new Error(`tool error '${code}' has an empty message`);
  }
  if (out.text.trim().length === 0) {
    throw new Error(`tool error '${code}' must carry a text content item`);
  }
  return out.message;
}

// ─── Output-schema validation ────────────────────────────────────────────────

export interface ListedTool {
  name: string;
  description?: string;
  inputSchema: Json;
  outputSchema?: Json;
  annotations?: Json;
}

const ajv = new AjvJsonSchemaValidator();

/** Throws if `structured` does not match the tool's published outputSchema. */
export function assertMatchesOutputSchema(
  tool: ListedTool | undefined,
  structured: Json,
): void {
  if (!tool?.outputSchema) {
    throw new Error(`tool ${tool?.name ?? '?'} has no outputSchema`);
  }
  const result = ajv.getValidator<Json>(tool.outputSchema)(structured);
  if (!result.valid) {
    throw new Error(
      `structuredContent of ${tool.name} does not match its outputSchema: ${result.errorMessage}\n${JSON.stringify(structured)}`,
    );
  }
}

// ─── Raw HTTP ────────────────────────────────────────────────────────────────

export interface RawResponse {
  status: number;
  headers: Headers;
  body: string;
  /** JSON-RPC messages in the body (JSON or SSE `data:` lines). */
  messages: Json[];
}

export async function rawMcp(
  baseUrl: string,
  method: 'GET' | 'POST' | 'DELETE',
  headers: Record<string, string>,
  body?: unknown,
): Promise<RawResponse> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method,
    headers: {
      Accept: 'application/json, text/event-stream',
      'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...headers,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    body: text,
    messages: parseMessages(res.headers.get('content-type') ?? '', text),
  };
}

function parseMessages(contentType: string, body: string): Json[] {
  const parse = (s: string): Json[] => {
    try {
      const v = JSON.parse(s) as unknown;
      if (Array.isArray(v)) return v as Json[];
      return v !== null && typeof v === 'object' ? [v as Json] : [];
    } catch {
      return [];
    }
  };
  if (contentType.includes('text/event-stream')) {
    return body
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .flatMap((line) => parse(line.slice(5).trim()));
  }
  return parse(body);
}

export function toolCallBody(id: number, name: string, args: Json): Json {
  return {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  };
}

/** One tools/call over raw HTTP (no initialize: the server is stateless). */
export async function rawToolCall(
  baseUrl: string,
  apiKey: string,
  id: number,
  name: string,
  args: Json,
): Promise<RawResponse> {
  return rawMcp(
    baseUrl,
    'POST',
    { Authorization: `Bearer ${apiKey}` },
    toolCallBody(id, name, args),
  );
}

/** The error code of a raw tools/call error result, if it is one. */
export function rawErrorCode(result: Json | undefined): string | undefined {
  if (result?.['isError'] !== true) return undefined;
  return parseToolErrorText(firstText(result)).code;
}

/** The tools/call result in a raw response, if any. */
export function rawResult(res: RawResponse): Json | undefined {
  const msg = res.messages.find((m) => m['result'] !== undefined);
  return msg?.['result'] as Json | undefined;
}

// ─── Seeding ─────────────────────────────────────────────────────────────────

export interface SeededKey {
  apiKeyId: string;
  apiKey: string;
}

export async function createTenant(
  prisma: PrismaClient,
  opts: {
    slug: string;
    isDemo?: boolean;
    isActive?: boolean;
    monthlyBudgetUsd?: string | null;
  },
): Promise<string> {
  const tenant = await prisma.tenant.create({
    data: {
      name: `MCP ${opts.slug}`,
      slug: opts.slug,
      plan: 'pro',
      isDemo: opts.isDemo ?? false,
      isActive: opts.isActive ?? true,
      monthlyBudgetUsd:
        opts.monthlyBudgetUsd === undefined || opts.monthlyBudgetUsd === null
          ? null
          : new Prisma.Decimal(opts.monthlyBudgetUsd),
    },
  });
  return tenant.id;
}

/**
 * Insert an API key directly. `scopes` goes into the contract's new
 * `api_keys.scopes text[]` column with raw SQL (the generated Prisma client
 * may predate it). Set scopes before the key's first use: AuthGuard caches
 * the auth context in Redis.
 */
export async function createApiKey(
  prisma: PrismaClient,
  tenantId: string,
  opts: { scopes?: string[]; isActive?: boolean; expiresAt?: Date } = {},
): Promise<SeededKey> {
  const apiKey = `lgk_${randomBytes(32).toString('hex')}`;
  const row = await prisma.apiKey.create({
    data: {
      tenantId,
      keyHash: hashApiKey(apiKey),
      keyPrefix: apiKey.slice(0, 14),
      name: 'mcp contract test key',
      isActive: opts.isActive ?? true,
      expiresAt: opts.expiresAt ?? null,
    },
  });
  if (opts.scopes !== undefined) {
    await prisma.$executeRawUnsafe(
      `UPDATE api_keys SET scopes = $1::text[] WHERE id = $2::uuid`,
      opts.scopes,
      row.id,
    );
  }
  return { apiKeyId: row.id, apiKey };
}

/** A provider config row; the router only reads provider + isActive. */
export async function addProviderConfig(
  prisma: PrismaClient,
  tenantId: string,
  provider: string,
  isActive = true,
): Promise<void> {
  await prisma.providerConfig.create({
    data: {
      tenantId,
      provider,
      apiKeyEncrypted: 'not-a-real-ciphertext',
      apiKeyIv: '00000000000000000000000000000000',
      isActive,
    },
  });
}

export interface UsageSeed {
  tenantId: string;
  provider: string;
  model: string;
  date: string;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: string;
  cachedRequests?: number;
}

export async function seedUsageDaily(
  prisma: PrismaClient,
  rows: UsageSeed[],
): Promise<void> {
  for (const r of rows) {
    await prisma.usageDaily.create({
      data: {
        tenantId: r.tenantId,
        provider: r.provider,
        model: r.model,
        date: new Date(`${r.date}T00:00:00.000Z`),
        totalRequests: r.requests,
        successfulRequests: r.requests,
        cachedRequests: r.cachedRequests ?? 0,
        errorRequests: 0,
        promptTokens: BigInt(r.promptTokens),
        completionTokens: BigInt(r.completionTokens),
        totalTokens: BigInt(r.promptTokens + r.completionTokens),
        totalCostUsd: new Prisma.Decimal(r.costUsd),
      },
    });
  }
}

export interface RuleSeed {
  tenantId: string | null;
  name: string;
  priority: number;
  conditions: Json;
  targetProvider: string;
  targetModel: string;
  isActive?: boolean;
}

export async function createRule(
  prisma: PrismaClient,
  r: RuleSeed,
): Promise<string> {
  const row = await prisma.routingRule.create({
    data: {
      tenantId: r.tenantId,
      name: r.name,
      priority: r.priority,
      conditions: r.conditions as Prisma.InputJsonValue,
      targetProvider: r.targetProvider,
      targetModel: r.targetModel,
      isActive: r.isActive ?? true,
    },
  });
  return row.id;
}

export async function tenantBudget(
  prisma: PrismaClient,
  tenantId: string,
): Promise<number | null> {
  const t = await prisma.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { monthlyBudgetUsd: true },
  });
  return t.monthlyBudgetUsd === null ? null : Number(t.monthlyBudgetUsd);
}

// ─── Audit table (mcp_tool_calls) ────────────────────────────────────────────

export interface AuditRow {
  id: string;
  tenant_id: string;
  api_key_id: string | null;
  request_id: string | null;
  tool: string;
  args: Json;
  outcome: string;
  error_code: string | null;
  duration_ms: number;
  created_at: Date;
}

export async function auditRows(
  prisma: PrismaClient,
  tenantId?: string,
): Promise<AuditRow[]> {
  const select = `SELECT id::text AS id, tenant_id::text AS tenant_id,
      api_key_id::text AS api_key_id, request_id, tool, args, outcome,
      error_code, duration_ms, created_at
    FROM mcp_tool_calls`;
  return tenantId === undefined
    ? prisma.$queryRawUnsafe<AuditRow[]>(`${select} ORDER BY created_at, id`)
    : prisma.$queryRawUnsafe<AuditRow[]>(
        `${select} WHERE tenant_id = $1::uuid ORDER BY created_at, id`,
        tenantId,
      );
}

export async function auditCount(prisma: PrismaClient): Promise<number> {
  const [{ n }] = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
    `SELECT count(*)::bigint AS n FROM mcp_tool_calls`,
  );
  return Number(n);
}

// ─── Redis ───────────────────────────────────────────────────────────────────

export async function scanKeys(
  redis: Redis,
  pattern: string,
): Promise<string[]> {
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(
      cursor,
      'MATCH',
      pattern,
      'COUNT',
      500,
    );
    cursor = next;
    keys.push(...batch);
  } while (cursor !== '0');
  return keys.sort();
}

// ─── Confirm tokens ──────────────────────────────────────────────────────────
// Contract (amended): token = payloadB64 + "." + sig, where
// payloadB64 = base64url(JSON payload) and
// sig = base64url(HMAC-SHA256(key = secret as UTF-8, data = payloadB64 string)).

export interface TokenPayload {
  v: number;
  tenantId: string;
  apiKeyId: string;
  proposed: number | null;
  previous: number | null;
  nonce: string;
  exp: number;
  [k: string]: unknown;
}

export function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

export function splitToken(token: string): [string, string] {
  const parts = token.split('.');
  if (parts.length !== 2) {
    throw new Error(
      `confirm token must have exactly 2 dot-separated parts: ${token}`,
    );
  }
  return [parts[0], parts[1]];
}

export function decodePayload(token: string): TokenPayload {
  const [p] = splitToken(token);
  return JSON.parse(
    Buffer.from(p, 'base64url').toString('utf8'),
  ) as TokenPayload;
}

function hmac(secret: string, data: Buffer | string): Buffer {
  return createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(data)
    .digest();
}

/** The contract signature of a base64url payload string. */
export function contractSig(payloadB64: string, secret: string): string {
  return b64url(hmac(secret, payloadB64));
}

/** Sign arbitrary payload bytes the contract way. */
export function signRaw(payloadBytes: Buffer, secret: string): string {
  const p = b64url(payloadBytes);
  return `${p}.${contractSig(p, secret)}`;
}

export function signToken(payload: Json, secret: string): string {
  return signRaw(Buffer.from(JSON.stringify(payload), 'utf8'), secret);
}

/**
 * The NON-contract reading (HMAC over the JSON bytes). A correct server must
 * reject tokens signed this way.
 */
export function signTokenOverJsonBytes(payload: Json, secret: string): string {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  return `${b64url(bytes)}.${b64url(hmac(secret, bytes))}`;
}

/** Change one character in the middle of a base64url string. */
export function flipChar(s: string): string {
  const i = Math.floor(s.length / 2);
  const c = s[i] === 'A' ? 'B' : 'A';
  return s.slice(0, i) + c + s.slice(i + 1);
}

// ─── Error hygiene ───────────────────────────────────────────────────────────

const LEAK_PATTERNS: RegExp[] = [
  /\n\s+at\s+\S+/, // stack frame
  /\bat\s+[\w.<>]+\s+\(.*:\d+:\d+\)/, // "at fn (file:1:2)"
  /\.(ts|js):\d+/, // file:line
  /node_modules/,
  /\/src\//,
  /\bSELECT\b[\s\S]*\bFROM\b/i,
  /\bINSERT\s+INTO\b/i,
  /\bUPDATE\s+"?\w+"?\s+SET\b/i,
  /\bDELETE\s+FROM\b/i,
  /prisma/i,
  /\bviolates\b/i,
  /\bcheck constraint\b/i,
  /\brelation\s+"/i,
  /\bP\d{4}\b/, // Prisma error codes
  /\bSQLSTATE\b/i,
  /ECONNREFUSED/,
  /\bTypeError\b|\bReferenceError\b/,
];

/** Throws if an error message or text looks like it leaks internals. */
export function assertNoLeak(...texts: string[]): void {
  for (const text of texts) {
    for (const re of LEAK_PATTERNS) {
      if (re.test(text)) {
        throw new Error(
          `error output leaks internals (${re}): ${text.slice(0, 500)}`,
        );
      }
    }
  }
}
