import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { UsageJobData } from './jobs/usage.job';

@Injectable()
export class UsageRepository {
  private readonly logger = new Logger(UsageRepository.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Record one gateway request for analytics, idempotently.
   *
   * In ONE transaction:
   *   1. INSERT the requests row with ON CONFLICT (id) DO NOTHING.
   *   2. Only if a row was inserted: create the request span and upsert the
   *      usage_daily counters.
   * A replayed or retried job therefore changes nothing in requests,
   * request_spans or usage_daily. Returns true if the row was new.
   *
   * The PK is the server-generated usageEventId (the X-Usage-Event-Id
   * response header and the usage_events id), never the client's
   * X-Request-Id, which is only stored in clientRequestId. A reused or
   * malformed client id therefore can neither drop nor break metering.
   */
  async recordRequest(data: UsageJobData): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const inserted = await this.insertRequestIfAbsent(data, tx);
      if (!inserted) return false;
      await this.createRequestSpan(
        {
          sessionId: data.sessionId,
          tenantId: data.tenantId,
          requestId: data.usageEventId,
          userLabel: data.userLabel,
        },
        tx,
      );
      await this.upsertDailyUsage(data, tx);
      return true;
    });
  }

  /** INSERT … ON CONFLICT (id) DO NOTHING. True if a row was inserted. */
  async insertRequestIfAbsent(
    data: UsageJobData,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<boolean> {
    const count = await client.$executeRaw(Prisma.sql`
      INSERT INTO requests (
        "id", "tenantId", "apiKeyId", "provider", "model", "requestedModel",
        "status", "cacheHit", "cacheType",
        "promptTokens", "completionTokens", "totalTokens", "costUsd",
        "latencyMs", "ttfbMs", "stream", "errorCode", "createdAt",
        "clientRequestId"
      ) VALUES (
        ${data.usageEventId}::uuid, ${data.tenantId}::uuid, ${data.apiKeyId}::uuid,
        ${data.provider}, ${data.model}, ${data.requestedModel},
        ${data.status}, ${data.cacheHit}, ${data.cacheType ?? null},
        ${data.promptTokens}, ${data.completionTokens},
        ${data.promptTokens + data.completionTokens}, ${data.costUsd},
        ${data.latencyMs}, ${data.ttfbMs ?? null}, ${data.stream},
        ${data.errorCode ?? null}, ${new Date(data.createdAt)},
        ${data.clientRequestId ?? null}
      )
      ON CONFLICT ("id") DO NOTHING
    `);
    return count === 1;
  }

  /**
   * Atomically increment daily usage aggregates.
   *
   * Prisma's upsert() cannot express increment-on-conflict semantics
   * (it would overwrite counters, not add to them). Raw SQL with
   * ON CONFLICT DO UPDATE SET field = table.field + delta is the
   * correct and only safe approach here.
   *
   * Rolling average formula:
   *   new_avg = (old_avg * old_count + new_value) / (old_count + 1)
   * Applied before the totalRequests increment so old_count is correct.
   */
  /**
   * Creates a RequestSpan row for session tracing.
   * Must be called after the requests row exists so the FK constraint on requestId is satisfied.
   */
  async createRequestSpan(
    data: {
      sessionId: string;
      tenantId: string;
      requestId: string;
      userLabel?: string;
      parentRequestId?: string;
    },
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    await client.requestSpan.create({
      data: {
        sessionId: data.sessionId,
        tenantId: data.tenantId,
        requestId: data.requestId,
        userLabel: data.userLabel ?? null,
        parentRequestId: data.parentRequestId ?? null,
      },
    });
  }

  /**
   * Returns all (tenantId, provider, model) rows in usage_daily for a specific date.
   * Used by DailyCloseJob to enumerate which Redis latency sorted sets to process.
   */
  async getUsageDailyRows(
    date: string,
  ): Promise<Array<{ tenantId: string; provider: string; model: string }>> {
    return this.prisma.usageDaily.findMany({
      where: { date: new Date(date) },
      select: { tenantId: true, provider: true, model: true },
    });
  }

  /**
   * Updates p95LatencyMs and avgLatencyMs for a specific (tenantId, provider, model, date) row.
   * Called by DailyCloseJob after computing exact percentiles from Redis sorted set samples.
   */
  async updateLatencyStats(
    tenantId: string,
    provider: string,
    model: string,
    date: string,
    p95LatencyMs: number,
    avgLatencyMs: number,
  ): Promise<void> {
    await this.prisma.usageDaily.update({
      where: {
        tenantId_provider_model_date: {
          tenantId,
          provider,
          model,
          date: new Date(date),
        },
      },
      data: { p95LatencyMs, avgLatencyMs },
    });
  }

  async upsertDailyUsage(
    data: UsageJobData,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    const date = new Date(data.createdAt).toISOString().split('T')[0]; // YYYY-MM-DD
    const rowId = randomUUID();
    const totalTokens = data.promptTokens + data.completionTokens;
    const isSuccess = data.status === 'success' ? 1 : 0;
    const isCached = data.cacheHit ? 1 : 0;
    // client_disconnected counts only towards totalRequests.
    const isError =
      data.status === 'error' || data.status === 'error_midstream' ? 1 : 0;

    await client.$executeRaw`
      INSERT INTO usage_daily (
        "id", "tenantId", "provider", "model", "date",
        "totalRequests", "successfulRequests", "cachedRequests", "errorRequests",
        "totalTokens", "promptTokens", "completionTokens",
        "totalCostUsd", "avgLatencyMs", "updatedAt"
      ) VALUES (
        ${rowId}::uuid, ${data.tenantId}::uuid, ${data.provider}, ${data.model}, ${date}::date,
        1,
        ${isSuccess}, ${isCached}, ${isError},
        ${totalTokens}, ${data.promptTokens}, ${data.completionTokens},
        ${data.costUsd}, ${data.latencyMs}, NOW()
      )
      ON CONFLICT ("tenantId", "provider", "model", "date")
      DO UPDATE SET
        "totalRequests"      = usage_daily."totalRequests" + 1,
        "successfulRequests" = usage_daily."successfulRequests" + ${isSuccess},
        "cachedRequests"     = usage_daily."cachedRequests" + ${isCached},
        "errorRequests"      = usage_daily."errorRequests" + ${isError},
        "totalTokens"        = usage_daily."totalTokens" + ${totalTokens},
        "promptTokens"       = usage_daily."promptTokens" + ${data.promptTokens},
        "completionTokens"   = usage_daily."completionTokens" + ${data.completionTokens},
        "totalCostUsd"       = usage_daily."totalCostUsd" + ${data.costUsd},
        "avgLatencyMs"       = (COALESCE(usage_daily."avgLatencyMs", 0) * usage_daily."totalRequests" + ${data.latencyMs}) / (usage_daily."totalRequests" + 1),
        "updatedAt"          = NOW()
    `;
  }
}
