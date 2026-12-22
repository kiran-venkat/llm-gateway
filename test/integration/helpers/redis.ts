import { Redis } from 'ioredis';
import { TEST_REDIS_DB } from './env';

/** FLUSHDB on the test Redis DB only. Refuses any other DB index. */
export async function flushRedis(redis: Redis): Promise<void> {
  const db = redis.options.db ?? 0;
  if (db !== TEST_REDIS_DB) {
    throw new Error(
      `flushRedis refused: client is on DB ${db}, expected ${TEST_REDIS_DB}`,
    );
  }
  await redis.flushdb();
}
