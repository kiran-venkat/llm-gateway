import { Module } from '@nestjs/common';
import { AnalyticsModule } from '../analytics/analytics.module';
import { ApiKeysModule } from '../api-keys/api-keys.module';
import { RateLimitModule } from '../rate-limit/rate-limit.module';
import { RouterModule } from '../router/router.module';
import { TenantsModule } from '../tenants/tenants.module';
import { UsageModule } from '../usage/usage.module';
import { McpController } from './mcp.controller';
import { McpRepository } from './mcp.repository';
import { McpServerFactory } from './mcp-server.factory';
import { McpService } from './mcp.service';
import { McpToolRunner } from './mcp-tool-runner.service';
import { McpToolsService } from './tools/mcp-tools.service';
import { SetBudgetService } from './tools/set-budget.service';

/**
 * MCP server at POST /mcp (docs/plans/mcp.md, ADR-007). ApiKeysModule and
 * TenantsModule provide AuthGuard's dependencies.
 */
@Module({
  imports: [
    ApiKeysModule,
    TenantsModule,
    AnalyticsModule,
    RouterModule,
    UsageModule,
    RateLimitModule,
  ],
  controllers: [McpController],
  providers: [
    McpRepository,
    McpToolRunner,
    McpToolsService,
    SetBudgetService,
    McpServerFactory,
    McpService,
  ],
})
export class McpModule {}
