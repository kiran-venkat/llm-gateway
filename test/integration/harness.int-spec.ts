import { PrismaClient } from '@prisma/client';
import { Redis } from 'ioredis';
import globalSetup from './global-setup';
import { appTables, resetDb } from './helpers/db';
import { assertSafeTestTarget, loadTestEnv } from './helpers/env';
import { flushRedis } from './helpers/redis';
import { seedMockTenant } from './helpers/seed';

class Rollback extends Error {}

describe('integration harness', () => {
  let prisma: PrismaClient;
  let redis: Redis;

  beforeAll(() => {
    prisma = new PrismaClient();
    redis = new Redis(process.env.REDIS_URL as string);
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await redis.quit();
  });

  beforeEach(async () => {
    await resetDb(prisma);
    await flushRedis(redis);
  });

  it('is connected to the _test database', async () => {
    const [{ db }] = await prisma.$queryRaw<Array<{ db: string }>>`
      SELECT current_database() AS db`;
    expect(db).toMatch(/_test$/);
  });

  it('writes a real row inside a transaction that rolls back', async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.tenant.create({
          data: { name: 'Rollback', slug: 'rollback-tenant' },
        });
        expect(await tx.tenant.count()).toBe(1);
        throw new Rollback('roll back');
      }),
    ).rejects.toBeInstanceOf(Rollback);

    expect(await prisma.tenant.count()).toBe(0);
  });

  it('resetDb leaves every app table empty and keeps migrations', async () => {
    await seedMockTenant(prisma);
    expect(await prisma.providerConfig.count()).toBe(1);

    await resetDb(prisma);

    const tables = await appTables(prisma);
    expect(tables).toEqual(
      expect.arrayContaining(['tenants', 'api_keys', 'provider_configs']),
    );
    for (const table of tables) {
      const [{ n }] = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
        `SELECT count(*) AS n FROM "public"."${table}"`,
      );
      expect({ table, n: Number(n) }).toEqual({ table, n: 0 });
    }
    const [{ n }] = await prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM _prisma_migrations`;
    expect(Number(n)).toBeGreaterThan(0);
  });

  it('flushRedis empties DB 15', async () => {
    await redis.set('tenant:x:probe', '1');
    await flushRedis(redis);
    expect(await redis.dbsize()).toBe(0);
  });

  describe('safety guard', () => {
    const redisUrl = 'redis://localhost:6379/15';
    const dbUrl = 'postgresql://gateway@localhost:5432/llmgateway_test';

    it('accepts the configured test targets', () => {
      expect(() => assertSafeTestTarget(loadTestEnv())).not.toThrow();
    });

    it.each([
      'postgresql://gateway@localhost:5432/llmgateway',
      'postgresql://gateway@localhost:5432/llmgateway_billing_dev',
      'postgresql://gateway@localhost:5432/llmgateway_test_backup',
    ])('rejects non-_test database %s', (databaseUrl) => {
      expect(() => assertSafeTestTarget({ databaseUrl, redisUrl })).toThrow(
        /does not end in '_test'/,
      );
    });

    it('rejects a remote database host', () => {
      expect(() =>
        assertSafeTestTarget({
          databaseUrl: 'postgresql://u@db.example.com:5432/x_test',
          redisUrl,
        }),
      ).toThrow(/not local/);
    });

    it.each([
      'redis://localhost:6379',
      'redis://localhost:6379/0',
      'redis://localhost:6379/14',
    ])('rejects Redis URL %s', (badRedis) => {
      expect(() =>
        assertSafeTestTarget({ databaseUrl: dbUrl, redisUrl: badRedis }),
      ).toThrow(/Redis DB index/);
    });

    it('globalSetup refuses TEST_DATABASE_URL pointing at a non-test DB', async () => {
      const saved = { ...process.env };
      process.env.TEST_DATABASE_URL =
        'postgresql://gateway@localhost:5432/llmgateway';
      try {
        await expect(globalSetup()).rejects.toThrow(/does not end in '_test'/);
      } finally {
        process.env = saved;
      }
    });

    it('flushRedis refuses a client on another DB', async () => {
      const other = new Redis({ db: 0, lazyConnect: true });
      try {
        await expect(flushRedis(other)).rejects.toThrow(/refused/);
        expect(other.status).toBe('wait'); // never connected
      } finally {
        other.disconnect();
      }
    });
  });
});
