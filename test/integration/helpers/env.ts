import { readFileSync } from 'fs';
import { resolve } from 'path';
import { parseEnv } from 'util';
import {
  isLocalHost,
  parseDatabaseUrl,
} from '../../../scripts/lib/mock-tenant';

export const REPO_ROOT = resolve(__dirname, '../../..');
export const TEST_REDIS_DB = 15;

export interface TestTargets {
  databaseUrl: string;
  redisUrl: string;
}

/**
 * Load .env.test into process.env, overriding anything already set so a
 * developer's shell can never point the tests at another database.
 * TEST_DATABASE_URL / TEST_REDIS_URL, when set, take precedence over the file.
 */
export function loadTestEnv(): TestTargets {
  const values = parseEnv(
    readFileSync(resolve(REPO_ROOT, '.env.test'), 'utf8'),
  );
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) process.env[key] = value;
  }
  if (process.env.TEST_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  }
  if (process.env.TEST_REDIS_URL) {
    process.env.REDIS_URL = process.env.TEST_REDIS_URL;
  }
  return {
    databaseUrl: process.env.DATABASE_URL ?? '',
    redisUrl: process.env.REDIS_URL ?? '',
  };
}

export function redisDbIndex(redisUrl: string): number {
  const path = new URL(redisUrl).pathname.replace(/^\//, '');
  return path === '' ? 0 : Number(path);
}

/**
 * SAFETY GUARD. Throws unless the database is a local `*_test` database and
 * Redis is local DB 15. Every destructive helper calls this first.
 */
export function assertSafeTestTarget({
  databaseUrl,
  redisUrl,
}: TestTargets): void {
  if (!databaseUrl || !redisUrl) {
    throw new Error(
      'Unsafe test target: DATABASE_URL and REDIS_URL are required',
    );
  }
  const db = parseDatabaseUrl(databaseUrl);
  if (!db.database.endsWith('_test')) {
    throw new Error(
      `Unsafe test target: database '${db.database}' does not end in '_test'`,
    );
  }
  if (!isLocalHost(db.host)) {
    throw new Error(
      `Unsafe test target: database host '${db.host}' is not local`,
    );
  }
  const redisHost = new URL(redisUrl).hostname;
  if (!isLocalHost(redisHost)) {
    throw new Error(
      `Unsafe test target: Redis host '${redisHost}' is not local`,
    );
  }
  const index = redisDbIndex(redisUrl);
  if (index !== TEST_REDIS_DB) {
    throw new Error(
      `Unsafe test target: Redis DB index is ${index}, expected ${TEST_REDIS_DB}`,
    );
  }
}
