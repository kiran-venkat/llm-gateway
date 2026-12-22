import { INestApplication, ValidationPipe } from '@nestjs/common';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';

/**
 * Global filters and pipes, shared by main.ts and the integration test app
 * (test/integration/helpers/app.ts) so tests exercise the real HTTP contract.
 */
export function applyGlobalPipesAndFilters(
  app: INestApplication,
  nodeEnv: string,
): void {
  app.useGlobalFilters(new GlobalExceptionFilter(nodeEnv));
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
}
