import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModuleBuilder } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bull';
import { getRedisConnectionToken } from '@nestjs-modules/ioredis';
import { Queue } from 'bull';
import { Redis } from 'ioredis';
import { Server } from 'http';
import { AppModule } from '../../../src/app.module';
import { applyGlobalPipesAndFilters } from '../../../src/app.setup';
import {
  AppConfigService,
  DemoConfig,
} from '../../../src/config/config.service';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { waitFor } from './wait';

/** Bull queues registered by the app; drained before each DB reset. */
const QUEUE_NAMES = [
  'usage',
  'cache',
  'daily-close',
  'billing-settle',
  'reservation-sweep',
  'demo-cleanup',
] as const;

export interface TestApp {
  app: INestApplication;
  server: Server;
  prisma: PrismaService;
  redis: Redis;
  /** Wait until no Bull job is waiting, active or delayed. */
  drainQueues(timeoutMs?: number): Promise<void>;
  /** Close Nest (Prisma, Bull queues, cron) and the shared ioredis client. */
  close(): Promise<void>;
}

export interface BootOptions {
  /** Override MOCK_PROVIDER_ENABLED for this app only. */
  mockEnabled?: boolean;
  /** Override RESERVATION_TTL_SECONDS for this app only (sweeper tests). */
  reservationTtlSeconds?: number;
  /**
   * Override DEMO_* settings. Read on every getDemoConfig() call, so a test
   * may mutate this object between requests.
   */
  demo?: Partial<DemoConfig>;
  /**
   * Override MCP_CONFIRM_SECRET for this app only: null = unset (MCP
   * set_budget disabled), a string = that secret. Omit to use .env.test.
   */
  mcpConfirmSecret?: string | null;
  /** Extra provider overrides (e.g. a fake TurnstileClient). */
  configure?: (builder: TestingModuleBuilder) => TestingModuleBuilder;
}

/**
 * Boot the real AppModule with the same global pipes and filters as main.ts.
 * ConfigModule validates .env.test once per test file (at import time), so
 * `mockEnabled` is applied by overriding AppConfigService instead of env.
 */
export async function bootApp(options: BootOptions = {}): Promise<TestApp> {
  let builder = Test.createTestingModule({ imports: [AppModule] });

  if (
    options.mockEnabled !== undefined ||
    options.reservationTtlSeconds !== undefined ||
    options.demo !== undefined ||
    options.mcpConfirmSecret !== undefined
  ) {
    const mockEnabled = options.mockEnabled;
    const ttl = options.reservationTtlSeconds;
    const demo = options.demo;
    const mcpSecret = options.mcpConfirmSecret;
    class OverriddenConfig extends AppConfigService {
      getDemoConfig(): DemoConfig {
        return { ...super.getDemoConfig(), ...demo };
      }
      isMockProviderEnabled(): boolean {
        return mockEnabled ?? super.isMockProviderEnabled();
      }
      getReservationTtlSeconds(): number {
        return ttl ?? super.getReservationTtlSeconds();
      }
      getMcpConfirmSecret(): string | undefined {
        if (mcpSecret === undefined) return super.getMcpConfirmSecret();
        return mcpSecret ?? undefined;
      }
    }
    builder = builder.overrideProvider(AppConfigService).useFactory({
      factory: (config: ConfigService) => new OverriddenConfig(config),
      inject: [ConfigService],
    });
  }

  if (options.configure) builder = options.configure(builder);

  const moduleRef = await builder.compile();
  // Scenario tests trigger expected provider errors; keep output quiet unless
  // TEST_LOG=1 is set for debugging.
  const app = moduleRef.createNestApplication({
    logger: process.env.TEST_LOG ? ['error', 'warn', 'log'] : false,
  });
  applyGlobalPipesAndFilters(app, process.env.NODE_ENV ?? 'test');
  await app.init();

  const redis = app.get<Redis>(getRedisConnectionToken());
  const prisma = app.get(PrismaService);
  const queues = QUEUE_NAMES.map((name) => app.get<Queue>(getQueueToken(name)));

  return {
    app,
    server: app.getHttpServer() as Server,
    prisma: app.get(PrismaService),
    redis,
    async drainQueues(timeoutMs = 10_000) {
      try {
        await waitFor(async () => {
          const counts = await Promise.all(queues.map((q) => q.getJobCounts()));
          const queuesIdle = counts.every(
            (c) => c.waiting === 0 && c.active === 0 && c.delayed === 0,
          );
          if (!queuesIdle) return false;
          // Inline record() calls run after the response without a Bull job,
          // so also wait for no other backend to be mid-query or mid-transaction.
          const [{ busy }] = await prisma.$queryRawUnsafe<
            Array<{ busy: bigint }>
          >(
            `SELECT count(*)::bigint AS busy FROM pg_stat_activity
             WHERE datname = current_database() AND state <> 'idle'
               AND pid <> pg_backend_pid()`,
          );
          return busy === BigInt(0);
        }, timeoutMs);
      } catch (err: unknown) {
        const counts = await Promise.all(
          queues.map(async (q) => [q.name, await q.getJobCounts()]),
        );
        const reason = err instanceof Error ? err.message : String(err);
        const activity = await prisma.$queryRawUnsafe<unknown[]>(
          `SELECT pid, state, wait_event_type, wait_event,
                  left(query, 160) AS query
           FROM pg_stat_activity
           WHERE datname = current_database() AND state <> 'idle' AND pid <> pg_backend_pid()`,
        );
        throw new Error(
          `${reason}; queues: ${JSON.stringify(counts)}; activity: ${JSON.stringify(activity, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`,
        );
      }
    },
    async close() {
      await app.close();
      if (redis.status !== 'end') {
        await redis.quit();
      }
    },
  };
}
