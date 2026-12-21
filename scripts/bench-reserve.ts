/**
 * Benchmark: the cost of a synchronous credit reservation on ONE hot wallet
 * (plan 6b §E, ADR-006), and an atomic Redis Lua check-and-decrement
 * baseline for the same workload (bench only; no production code uses it).
 *
 *   npm run bench:reserve
 *
 * Postgres: each worker loops ReservationService.reserve() (the real hot-path
 * transaction: lock the tenant's accounts, post the reserve entry, insert the
 * reservation) then releases it through the real settle path
 * (UsageRecorder.record() of a pre-output-failure event → settle transaction
 * with the release shape). Measured per level: reserves/s, reserve-transaction
 * latency p50/p95/p99 (wall time of reserve(), i.e. what the request path
 * waits, pool wait included) and settle-transaction latency p50/p99.
 *
 * Redis: the same loop as EVALSHA (GET, compare, DECRBY) then INCRBY on one
 * key, over one ioredis connection.
 *
 * Levels: 1, 10, 50, 100 concurrent workers; BENCH_WARMUP_S (default 2) of
 * warm-up, then BENCH_SECONDS (default 10) measured. Prisma pool pinned with
 * BENCH_POOL (default 20) via connection_limit.
 *
 * SAFETY: refuses to run unless DATABASE_URL is local and the database is
 * exactly `llmgateway_billing_dev`, and REDIS_URL is local DB 14. Creates a
 * fresh `bench-*` tenant each run. Each Postgres iteration appends a
 * usage_event, a reservation and two journal entries to that dev database
 * (it is a throwaway DB; recreate it per the README to reclaim space).
 */
import { randomUUID } from 'crypto';
import { cpus, totalmem } from 'os';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PrismaClient } from '@prisma/client';
import { Redis } from 'ioredis';
import {
  isLocalHost,
  parseDatabaseUrl,
  seedMockBilling,
  upsertMockTenant,
} from './lib/mock-tenant';

const ALLOWED_DATABASE = 'llmgateway_billing_dev';
const ALLOWED_REDIS_DB = 14;
const LEVELS = (process.env.BENCH_LEVELS ?? '1,10,50,100')
  .split(',')
  .map((s) => Number(s.trim()));
const WARMUP_MS = Number(process.env.BENCH_WARMUP_S ?? 2) * 1000;
const MEASURE_MS = Number(process.env.BENCH_SECONDS ?? 10) * 1000;
const POOL = Number(process.env.BENCH_POOL ?? 20);
const MODEL = 'mock-small';

const logger = new Logger('bench-reserve');

export function assertBenchTarget(
  databaseUrl: string | undefined,
  redisUrl: string | undefined,
): void {
  if (!databaseUrl || !redisUrl) {
    throw new Error('DATABASE_URL and REDIS_URL are required');
  }
  const { host, database } = parseDatabaseUrl(databaseUrl);
  if (!isLocalHost(host)) {
    throw new Error(`Refusing to bench: database host '${host}' is not local`);
  }
  if (database !== ALLOWED_DATABASE) {
    throw new Error(
      `Refusing to bench: database '${database}' is not '${ALLOWED_DATABASE}'`,
    );
  }
  const redis = new URL(redisUrl);
  if (!isLocalHost(redis.hostname)) {
    throw new Error(
      `Refusing to bench: Redis host '${redis.hostname}' is not local`,
    );
  }
  const db = Number(redis.pathname.replace(/^\//, '') || '0');
  if (db !== ALLOWED_REDIS_DB) {
    throw new Error(
      `Refusing to bench: Redis DB ${db}, expected ${ALLOWED_REDIS_DB}`,
    );
  }
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

interface LevelResult {
  workers: number;
  ops: number;
  seconds: number;
  errors: number;
  reserve: number[];
  settle: number[];
}

/** Run `workers` loops of `iteration` for warm-up + measure; collect ms. */
async function runLevel(
  workers: number,
  iteration: () => Promise<{ reserveMs: number; settleMs: number }>,
): Promise<LevelResult> {
  const result: LevelResult = {
    workers,
    ops: 0,
    seconds: MEASURE_MS / 1000,
    errors: 0,
    reserve: [],
    settle: [],
  };
  const start = Date.now();
  const measureFrom = start + WARMUP_MS;
  const end = measureFrom + MEASURE_MS;
  const firstErrors: string[] = [];
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (Date.now() < end) {
        const began = Date.now();
        try {
          const r = await iteration();
          if (began >= measureFrom && Date.now() <= end) {
            result.ops += 1;
            result.reserve.push(r.reserveMs);
            result.settle.push(r.settleMs);
          }
        } catch (err: unknown) {
          result.errors += 1;
          if (firstErrors.length < 3) {
            firstErrors.push(err instanceof Error ? err.message : String(err));
          }
        }
      }
    }),
  );
  if (firstErrors.length > 0) {
    logger.warn(`level ${workers}: errors: ${firstErrors.join(' | ')}`);
  }
  result.reserve.sort((a, b) => a - b);
  result.settle.sort((a, b) => a - b);
  return result;
}

const ms = (start: bigint): number =>
  Number(process.hrtime.bigint() - start) / 1e6;
const f = (n: number): string => n.toFixed(2);

const LUA_RESERVE = `
local bal = tonumber(redis.call('GET', KEYS[1]) or '0')
local amt = tonumber(ARGV[1])
if bal < amt then return -1 end
return redis.call('DECRBY', KEYS[1], amt)
`;

async function main(): Promise<void> {
  assertBenchTarget(process.env.DATABASE_URL, process.env.REDIS_URL);
  // Pin the pool before the app (and its PrismaService) reads the URL.
  const pinned = new URL(process.env.DATABASE_URL as string);
  pinned.searchParams.set('connection_limit', String(POOL));
  process.env.DATABASE_URL = pinned.toString();

  const encryptionKey = Buffer.from(process.env.ENCRYPTION_KEY ?? '', 'hex');
  const prisma = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
  const slug = `bench-${Date.now()}`;
  const seed = await upsertMockTenant(prisma, encryptionKey, slug);
  await seedMockBilling(prisma, seed.tenantId, '1000000');
  const versions = await prisma.$queryRaw<Array<{ version: string }>>`
    SELECT version() AS version`;
  await prisma.$disconnect();

  // Import after the env is final: ConfigModule validates at import time.
  const { AppModule } = await import('../src/app.module');
  const { ReservationService } =
    await import('../src/modules/billing/reservations/reservation.service');
  const { UsageRecorder } =
    await import('../src/modules/billing/metering/usage-recorder.service');
  const { buildUsageEvent } =
    await import('../src/modules/billing/metering/usage-event.mapping');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  const reservations = app.get(ReservationService);
  const recorder = app.get(UsageRecorder);

  const postgresIteration = async () => {
    const usageEventId = randomUUID();
    const t0 = process.hrtime.bigint();
    await reservations.reserve({
      tenantId: seed.tenantId,
      apiKeyId: seed.apiKeyId,
      usageEventId,
      provider: 'mock',
      model: MODEL,
      messages: [{ content: 'bench reserve' }],
      maxTokens: 16,
      at: new Date(),
    });
    const reserveMs = ms(t0);
    const t1 = process.hrtime.bigint();
    const result = await recorder.record(
      buildUsageEvent({
        id: usageEventId,
        tenantId: seed.tenantId,
        apiKeyId: seed.apiKeyId,
        clientRequestId: null,
        provider: 'mock',
        model: MODEL,
        requestedModel: MODEL,
        stream: false,
        cacheHit: false,
        outcome: 'provider_error_before_output',
        promptTokens: 0,
        completionTokens: 0,
        usageSource: 'none',
        occurredAt: new Date(),
        providerCostUsdMicros: 0,
      }),
    );
    if (result !== 'inserted') throw new Error(`record() → ${result}`);
    return { reserveMs, settleMs: ms(t1) };
  };

  const pg: LevelResult[] = [];
  for (const level of LEVELS) {
    logger.log(`Postgres: ${level} workers…`);
    pg.push(await runLevel(level, postgresIteration));
  }
  await app.close();

  // Redis Lua baseline on DB 14, key under the tenant prefix.
  const redis = new Redis(process.env.REDIS_URL as string);
  const key = `tenant:${seed.tenantId}:bench:wallet`;
  const amount = 100_000;
  await redis.set(key, String(1_000_000_000_000));
  const sha = (await redis.script('LOAD', LUA_RESERVE)) as string;
  const redisIteration = async () => {
    const t0 = process.hrtime.bigint();
    const left = (await redis.evalsha(sha, 1, key, amount)) as number;
    const reserveMs = ms(t0);
    if (left < 0) throw new Error('lua: insufficient');
    const t1 = process.hrtime.bigint();
    await redis.incrby(key, amount);
    return { reserveMs, settleMs: ms(t1) };
  };
  const rd: LevelResult[] = [];
  for (const level of LEVELS) {
    logger.log(`Redis Lua: ${level} workers…`);
    rd.push(await runLevel(level, redisIteration));
  }
  const info = await redis.info('server');
  const redisVersion = /redis_version:(\S+)/.exec(info)?.[1] ?? 'unknown';
  await redis.del(key);
  await redis.quit();

  const cpu = cpus();
  const lines: string[] = [];
  lines.push('## bench-reserve');
  lines.push('');
  lines.push(
    `Machine: ${cpu[0]?.model ?? 'unknown'}, ${cpu.length} cores, ${(totalmem() / 2 ** 30).toFixed(0)} GiB RAM · Node ${process.version}`,
  );
  lines.push(`Postgres: ${versions[0].version}`);
  lines.push(`Redis: ${redisVersion} (DB ${ALLOWED_REDIS_DB})`);
  lines.push(
    `Prisma pool: connection_limit=${POOL} · warm-up ${WARMUP_MS / 1000} s, measured ${MEASURE_MS / 1000} s per level · one wallet (tenant ${slug})`,
  );
  lines.push('');
  lines.push('### Postgres (reserve() then release via record())');
  lines.push('');
  lines.push(
    '| workers | reserves/s | reserve p50 ms | reserve p95 ms | reserve p99 ms | settle p50 ms | settle p99 ms | errors |',
  );
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of pg) {
    lines.push(
      `| ${r.workers} | ${(r.ops / r.seconds).toFixed(0)} | ${f(percentile(r.reserve, 50))} | ${f(percentile(r.reserve, 95))} | ${f(percentile(r.reserve, 99))} | ${f(percentile(r.settle, 50))} | ${f(percentile(r.settle, 99))} | ${r.errors} |`,
    );
  }
  lines.push('');
  lines.push(
    '### Redis Lua baseline (EVALSHA check-and-decrement, then INCRBY)',
  );
  lines.push('');
  lines.push(
    '| workers | reserves/s | reserve p50 ms | reserve p95 ms | reserve p99 ms | release p50 ms | release p99 ms | errors |',
  );
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of rd) {
    lines.push(
      `| ${r.workers} | ${(r.ops / r.seconds).toFixed(0)} | ${f(percentile(r.reserve, 50))} | ${f(percentile(r.reserve, 95))} | ${f(percentile(r.reserve, 99))} | ${f(percentile(r.settle, 50))} | ${f(percentile(r.settle, 99))} | ${r.errors} |`,
    );
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  if ([...pg, ...rd].some((r) => r.errors > 0)) process.exitCode = 1;
}

if (require.main === module) {
  // Exit explicitly: a timer left by the app context (e.g. the provider
  // status probe, a known open handle) would keep the process alive.
  main()
    .then(() => process.exit(process.exitCode ?? 0))
    .catch((err: unknown) => {
      logger.error(
        err instanceof Error ? (err.stack ?? err.message) : String(err),
      );
      process.exit(1);
    });
}
