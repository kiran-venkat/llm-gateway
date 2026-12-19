// Runs in every test file's environment before any module is imported, so
// AppModule's ConfigModule validates against .env.test values.
import { assertSafeTestTarget, loadTestEnv } from './helpers/env';

assertSafeTestTarget(loadTestEnv());
