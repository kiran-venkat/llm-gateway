import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bull';
import { getRedisConnectionToken } from '@nestjs-modules/ioredis';
import { Queue } from 'bull';
import { Redis } from 'ioredis';
import { Server } from 'http';
import { AppModule } from '../../../src/app.module';
import { applyGlobalPipesAndFilters } from '../../../src/app.setup';
import { AppConfigService } from '../../../src/config/config.service';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { waitFor } from './wait';

/** Bull queues registered by the app; drained before each DB reset. */
const QUEUE_NAMES = [
  'usage',
  'cache',
  'daily-close',
  'billing-settle',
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
}

/**
 * Boot the real AppModule with the same global pipes and filters as main.ts.
 * ConfigModule validates .env.test once per test file (at import time), so
 * `mockEnabled` is applied by overriding AppConfigService instead of env.
 */
export async function bootApp(options: BootOptions = {}): Promise<TestApp> {
  let builder = Test.createTestingModule({ imports: [AppModule] });

  if (options.mockEnabled !== undefined) {
    const mockEnabled = options.mockEnabled;
    class OverriddenConfig extends AppConfigService {
      isMockProviderEnabled(): boolean {
        return mockEnabled;
      }
    }
    builder = builder.overrideProvider(AppConfigService).useFactory({
      factory: (config: ConfigService) => new OverriddenConfig(config),
      inject: [ConfigService],
    });
  }

  const moduleRef = await builder.compile();
  // Scenario tests trigger expected provider errors; keep output quiet unless
  // TEST_LOG=1 is set for debugging.
  const app = moduleRef.createNestApplication({
    logger: process.env.TEST_LOG ? ['error', 'warn', 'log'] : false,
  });
  applyGlobalPipesAndFilters(app, process.env.NODE_ENV ?? 'test');
  await app.init();

  const redis = app.get<Redis>(getRedisConnectionToken());
  const queues = QUEUE_NAMES.map((name) => app.get<Queue>(getQueueToken(name)));

  return {
    app,
    server: app.getHttpServer() as Server,
    prisma: app.get(PrismaService),
    redis,
    async drainQueues(timeoutMs = 10_000) {
      await waitFor(async () => {
        const counts = await Promise.all(queues.map((q) => q.getJobCounts()));
        return counts.every(
          (c) => c.waiting === 0 && c.active === 0 && c.delayed === 0,
        );
      }, timeoutMs);
    },
    async close() {
      await app.close();
      if (redis.status !== 'end') {
        await redis.quit();
      }
    },
  };
}
