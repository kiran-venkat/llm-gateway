import * as http from 'http';
import { ChildProcess, spawn } from 'child_process';
import { closeSync, existsSync, mkdtempSync, openSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { Prisma, PrismaClient } from '@prisma/client';
import { Redis } from 'ioredis';
import { resetDb } from '../integration/helpers/db';
import { bootApp, TestApp } from '../integration/helpers/app';
import { flushRedis } from '../integration/helpers/redis';
import { seedMockTenant, SeededMockTenant } from '../integration/helpers/seed';
import { seedMockPricesAndDefaultCard } from '../integration/helpers/rate-card';
import { balances } from '../integration/helpers/ledger';
import { failingChecks } from '../integration/helpers/invariants';
import {
  REPO_ROOT,
  assertSafeTestTarget,
  loadTestEnv,
} from '../integration/helpers/env';
import { waitFor } from '../integration/helpers/wait';
import { parseCredits } from '../../src/modules/billing/credits.util';
import {
  FireResult,
  fire,
  freePort,
  usageEventIdOf,
} from './helpers/http-client';
import { markdownTable, printBlock } from './helpers/report';

/**
 * Plan 6b §D 1: a real crash. The built app (`node dist/main.js`) runs as a
 * child process against the test DB / Redis DB 15 on a free ephemeral port,
 * with RESERVATION_TTL_SECONDS=5. 50 slow streams start (slow=100, 20
 * chunks ≈ 2 s each); once about half are streaming the child gets SIGKILL
 * (no shutdown hooks, no settle). A second child is started; its own
 * every-minute sweeper cron must expire and release every reservation whose
 * event never arrived. Then the books are checked from the test process.
 *
 * The child runs in an empty temp directory, so it reads no `.env` and its
 * boot-time openapi.json lands there, not in the repo.
 */

const STREAMS = 50;
const CHUNKS = 20;
const SLOW_MS = 100;
const TTL_SECONDS = 5;
const CREDITS = '1000';

jest.setTimeout(240_000);

interface Child {
  proc: ChildProcess;
  port: number;
  exited: Promise<number | null>;
}

describe('Crash: SIGKILL mid-stream, restart, sweep (slice 6b)', () => {
  const env = loadTestEnv();
  let prisma: PrismaClient;
  let redis: Redis;
  let tenant: SeededMockTenant;
  let workDir: string;
  const children: Child[] = [];
  let t: TestApp | undefined;
  let keepLogs = false;

  async function startChild(name: string): Promise<Child> {
    assertSafeTestTarget(env);
    const port = await freePort();
    const log = openSync(join(workDir, `${name}.log`), 'a');
    const proc = spawn(process.execPath, [resolve(REPO_ROOT, 'dist/main.js')], {
      cwd: workDir,
      env: {
        ...process.env,
        DATABASE_URL: env.databaseUrl,
        REDIS_URL: env.redisUrl,
        NODE_ENV: 'test',
        PORT: String(port),
        RESERVATION_TTL_SECONDS: String(TTL_SECONDS),
      },
      stdio: ['ignore', log, log],
    });
    closeSync(log);
    const exited = new Promise<number | null>((r) =>
      proc.once('exit', (code) => r(code)),
    );
    const child = { proc, port, exited };
    children.push(child);
    await waitFor(
      () =>
        new Promise<boolean>((ok) => {
          const req = http.get(
            { host: '127.0.0.1', port, path: '/health' },
            (res) => {
              res.resume();
              ok(res.statusCode === 200);
            },
          );
          req.on('error', () => ok(false));
        }),
      30_000,
      200,
    );
    return child;
  }

  beforeAll(async () => {
    if (!existsSync(resolve(REPO_ROOT, 'dist/main.js'))) {
      throw new Error(
        'dist/main.js is missing: run `npm run build` (test:concurrency does)',
      );
    }
    assertSafeTestTarget(env);
    workDir = mkdtempSync(join(tmpdir(), 'llmgw-crash-'));
    prisma = new PrismaClient({ datasourceUrl: env.databaseUrl });
    redis = new Redis(env.redisUrl);
    await resetDb(prisma);
    await flushRedis(redis);
    tenant = await seedMockTenant(prisma, 'crash-tenant', { credits: CREDITS });
    await seedMockPricesAndDefaultCard(prisma);
  });

  afterAll(async () => {
    for (const c of children) {
      if (c.proc.exitCode === null && c.proc.signalCode === null) {
        c.proc.kill('SIGKILL');
        await c.exited;
      }
    }
    if (t) {
      await t.drainQueues(30_000);
      await t.close();
    }
    await prisma.$disconnect();
    await redis.quit();
    if (keepLogs) {
      process.stdout.write(`crash test logs kept in ${workDir}\n`);
    } else {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('SIGKILL with ~half the streams mid-flight: after a restart the sweeper releases every orphaned reservation; customer not charged for them; invariants hold', async () => {
    keepLogs = true; // until the test gets to the end
    const first = await startChild('first');
    const agent = new http.Agent({ keepAlive: true, maxSockets: 100 });
    let started = 0;
    let killedAt = 0;
    const kill = (): void => {
      if (killedAt === 0) {
        killedAt = Date.now();
        first.proc.kill('SIGKILL');
      }
    };
    const t0 = Date.now();
    const results: FireResult[] = await Promise.all(
      Array.from({ length: STREAMS }, (_, i) =>
        fire({
          agent,
          port: first.port,
          path: '/v1/chat/completions',
          apiKey: tenant.apiKey,
          body: {
            model: 'mock-small',
            max_tokens: CHUNKS,
            stream: true,
            messages: [
              {
                role: 'user',
                content: `crash stream ${i} [[mock:slow=${SLOW_MS}]]`,
              },
            ],
          },
          onFirstChunk: () => {
            started += 1;
            if (started >= STREAMS / 2) kill();
          },
        }),
      ),
    );
    agent.destroy();
    kill(); // in case fewer than half ever started
    await first.exited;
    expect(first.proc.signalCode).toBe('SIGKILL');

    const completed = results.filter((r) =>
      r.body.includes('data: [DONE]'),
    ).length;
    const startedCount = results.filter((r) => r.started).length;
    const killedMidStream = startedCount - completed;
    const heldAtKill = await prisma.reservation.count({
      where: { tenantId: tenant.tenantId, status: 'held' },
    });
    const eventsAtKill = await prisma.usageEvent.count({
      where: { tenantId: tenant.tenantId },
    });

    // Restart; the new process's own cron sweeper must clean up.
    const restartAt = Date.now();
    await startChild('second');
    await waitFor(
      async () =>
        (await prisma.reservation.count({
          where: { tenantId: tenant.tenantId, status: 'held' },
        })) === 0,
      100_000,
      500,
    );
    const sweptAfterMs = Date.now() - restartAt;
    const second = children[1];
    second.proc.kill('SIGTERM');
    await second.exited;

    // Check the books from a fresh in-process app (no request traffic).
    t = await bootApp();
    await t.drainQueues(30_000);
    const reservations = await prisma.reservation.findMany({
      where: { tenantId: tenant.tenantId },
    });
    const eventIds = new Set(
      (
        await prisma.usageEvent.findMany({
          where: { tenantId: tenant.tenantId },
          select: { id: true },
        })
      ).map((e) => e.id),
    );
    const orphans = reservations.filter((r) => !eventIds.has(r.usageEventId));
    for (const r of orphans) {
      expect(r.status).toBe('expired');
      expect(
        await prisma.journalEntry.count({
          where: { idempotencyKey: `expire:${r.id}` },
        }),
      ).toBe(1);
      expect(
        await prisma.journalEntry.count({
          where: { idempotencyKey: `settle:${r.usageEventId}` },
        }),
      ).toBe(0);
    }
    for (const r of reservations.filter((x) => eventIds.has(x.usageEventId))) {
      expect(['settled', 'released']).toContain(r.status);
    }
    // Every response we saw an id for maps to a reservation (all were reserved).
    const seenIds = results.map(usageEventIdOf).filter((x): x is string => !!x);
    const reservedIds = new Set(reservations.map((r) => r.usageEventId));
    expect(seenIds.filter((id) => !reservedIds.has(id))).toEqual([]);

    const [{ billable, written }] = await prisma.$queryRaw<
      Array<{ billable: bigint; written: bigint }>
    >(Prisma.sql`
      SELECT
        (SELECT COALESCE(sum(total_ucr), 0) FROM usage_charges
          WHERE tenant_id = ${tenant.tenantId}::uuid AND billable)::bigint AS billable,
        (SELECT COALESCE(sum(written_off_ucr), 0) FROM reservations
          WHERE tenant_id = ${tenant.tenantId}::uuid)::bigint AS written`);
    const bal = await balances(prisma, tenant.tenantId);
    expect(bal.customer_reserved).toBe(0n);
    expect(bal.customer_available).toBe(
      parseCredits(CREDITS) - (billable - written),
    );
    expect(await failingChecks(t, { sweepGraceSeconds: 0 })).toEqual([]);

    // The scenario must actually have exercised the crash path.
    expect(killedMidStream).toBeGreaterThan(0);
    expect(orphans.length).toBeGreaterThan(0);

    printBlock(
      'Crash test (SIGKILL mid-stream)',
      markdownTable(
        [
          'streams',
          'started',
          'completed before kill',
          'killed mid-stream',
          'never started',
          'held at kill',
          'events at kill',
          'events final',
          'reservations',
          'expired + released',
          'kill at ms',
          'swept after restart ms',
        ],
        [
          [
            STREAMS,
            startedCount,
            completed,
            killedMidStream,
            STREAMS - startedCount,
            heldAtKill,
            eventsAtKill,
            eventIds.size,
            reservations.length,
            orphans.length,
            killedAt - t0,
            sweptAfterMs,
          ],
        ],
      ),
    );
    keepLogs = false;
  });
});
