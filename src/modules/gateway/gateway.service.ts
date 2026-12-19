import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { AppLoggerService } from '../../common/logger/app-logger.service';
import { Queue } from 'bull';
import { Response } from 'express';
import { randomUUID } from 'crypto';
import { AuthContext } from '../../common/interfaces/auth-context.interface';
import { GatewayRequest } from '../../common/dto/gateway-request.dto';
import { GatewayResponse } from '../../common/dto/gateway-response.dto';
import { isGatewayError } from '../../common/dto/gateway-error.dto';
import { RoutingDecision } from '../../common/interfaces/routing-decision.interface';
import { RouterService, RouterRequest } from '../router/router.service';
import { AdapterRegistry } from '../providers/registry/adapter.registry';
import { ProviderConfigsRepository } from '../providers/provider-configs.repository';
import {
  StreamOutcome,
  StreamOutcomeKind,
  StreamService,
} from '../stream/stream.service';
import { ChatCompletionRequestDto } from './dto/chat-completion-request.dto';
import { CacheJobData } from '../usage/jobs/cache.job';
import { UsageJobData } from '../usage/jobs/usage.job';
import { CostCalculatorService } from '../usage/cost-calculator.service';

/** requests.status for each way a stream can end. */
export const STREAM_OUTCOME_STATUS: Record<
  StreamOutcomeKind,
  UsageJobData['status']
> = {
  success: 'success',
  error_before_output: 'error',
  error_midstream: 'error_midstream',
  client_disconnected: 'client_disconnected',
};

/** errorCode for a usage row: the GatewayError code, else 'unknown'. */
function errorCodeOf(err: unknown): string {
  return isGatewayError(err) ? err.code : 'unknown';
}

export interface GatewayCompleteResult {
  response: GatewayResponse;
  decision: RoutingDecision;
  requestId: string;
  durationMs: number;
  costUsd: number;
}

@Injectable()
export class GatewayService {
  private readonly logger = new AppLoggerService(GatewayService.name);

  constructor(
    private readonly routerService: RouterService,
    private readonly adapterRegistry: AdapterRegistry,
    private readonly providerConfigsRepo: ProviderConfigsRepository,
    private readonly streamService: StreamService,
    @InjectQueue('usage') private readonly usageQueue: Queue,
    @InjectQueue('cache') private readonly cacheQueue: Queue,
    private readonly costCalculator: CostCalculatorService,
  ) {}

  private async resolveAdapter(
    dto: ChatCompletionRequestDto,
    ctx: AuthContext,
    xProvider?: string,
    xTag?: string,
    precomputedDecision?: RoutingDecision,
  ) {
    const decision =
      precomputedDecision ??
      (await this.routerService.resolve(
        {
          model: dto.model,
          messages: dto.messages,
          maxTokens: dto.max_tokens,
          temperature: dto.temperature,
          stream: dto.stream,
          tenantId: ctx.tenantId,
          xProvider,
          xTag,
        } satisfies RouterRequest,
        ctx.tenantId,
      ));
    const apiKey = await this.providerConfigsRepo.getDecryptedApiKey(
      ctx.tenantId,
      decision.provider,
    );
    const adapter = this.adapterRegistry.get(decision.provider);
    return { decision, apiKey, adapter };
  }

  private buildGatewayRequest(
    dto: ChatCompletionRequestDto,
    ctx: AuthContext,
    model: string,
    stream: boolean,
  ): GatewayRequest {
    return {
      model,
      messages: dto.messages,
      maxTokens: dto.max_tokens,
      temperature: dto.temperature,
      stream,
      tenantId: ctx.tenantId,
    };
  }

  private enqueueUsageJob(data: UsageJobData): void {
    void this.usageQueue
      .add('track-usage', data, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
      })
      .catch((err: unknown) =>
        this.logger.error('Failed to enqueue usage job', err),
      );
  }

  private async callWithRetry(
    fn: () => Promise<GatewayResponse>,
    requestId: string,
  ): Promise<GatewayResponse> {
    try {
      return await fn();
    } catch (err: unknown) {
      if (isGatewayError(err) && err.retryable) {
        this.logger.warn('Retrying retryable provider error after 500ms', {
          requestId,
          code: err.code,
          provider: err.provider,
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 500));
        return await fn();
      }
      throw err;
    }
  }

  private enqueueCacheJob(data: CacheJobData): void {
    void this.cacheQueue
      .add('cache-response', data)
      .catch((err: unknown) =>
        this.logger.error('Failed to enqueue cache job', err),
      );
  }

  async complete(
    dto: ChatCompletionRequestDto,
    ctx: AuthContext,
    requestId: string,
    xProvider?: string,
    xTag?: string,
    precomputedDecision?: RoutingDecision,
    cacheKey?: string,
    sessionId?: string,
    userLabel?: string,
  ): Promise<GatewayCompleteResult> {
    const startMs = Date.now();

    const { decision, apiKey, adapter } = await this.resolveAdapter(
      dto,
      ctx,
      xProvider,
      xTag,
      precomputedDecision,
    );
    const gatewayRequest = this.buildGatewayRequest(
      dto,
      ctx,
      decision.model,
      false,
    );
    let response: GatewayResponse;
    try {
      response = await this.callWithRetry(
        () => adapter.complete(gatewayRequest, apiKey),
        requestId,
      );
    } catch (err: unknown) {
      // Meter the failed call (one job even if callWithRetry tried twice),
      // then rethrow unchanged so the controller maps it to an HTTP error.
      this.enqueueUsageJob({
        requestId,
        tenantId: ctx.tenantId,
        apiKeyId: ctx.apiKeyId,
        provider: decision.provider,
        model: decision.model,
        requestedModel: dto.model,
        status: 'error',
        cacheHit: false,
        promptTokens: adapter.estimateTokens(gatewayRequest.messages),
        completionTokens: 0,
        costUsd: 0, // recalculated by UsageJob from the prompt estimate
        latencyMs: Date.now() - startMs,
        stream: false,
        errorCode: errorCodeOf(err),
        createdAt: new Date().toISOString(),
        sessionId: sessionId ?? randomUUID(),
        userLabel,
      });
      throw err;
    }
    const durationMs = Date.now() - startMs;

    // Calculate cost on the hot path so it's available for response headers.
    // The UsageJob re-checks: if costUsd is 0 and status is 'success', it
    // recalculates (safety net for unknown models or pricing cache miss).
    const costUsd = await this.costCalculator.calculateCost(
      response.provider,
      response.model,
      response.promptTokens,
      response.completionTokens,
    );

    this.enqueueUsageJob({
      requestId,
      tenantId: ctx.tenantId,
      apiKeyId: ctx.apiKeyId,
      provider: decision.provider,
      model: decision.model,
      requestedModel: dto.model,
      status: 'success',
      cacheHit: false,
      promptTokens: response.promptTokens,
      completionTokens: response.completionTokens,
      costUsd,
      latencyMs: durationMs,
      stream: false,
      createdAt: new Date().toISOString(),
      sessionId: sessionId ?? randomUUID(),
      userLabel,
    });

    this.logger.log('Request completed', {
      requestId,
      tenantId: ctx.tenantId,
      provider: decision.provider,
      model: decision.model,
      promptTokens: response.promptTokens,
      completionTokens: response.completionTokens,
      costUsd,
      latencyMs: durationMs,
      cacheHit: false,
    });

    if (cacheKey) {
      this.enqueueCacheJob({
        cacheKey,
        tenantId: ctx.tenantId,
        provider: response.provider,
        model: response.model,
        content: response.content,
        promptTokens: response.promptTokens,
        completionTokens: response.completionTokens,
        ttlSeconds: 3600,
      });
    }

    return { response, decision, requestId, durationMs, costUsd };
  }

  /**
   * Streaming path — resolves provider, delegates to StreamService.proxy().
   * Does NOT return a value; response is ended inside proxy().
   *
   * Every outcome is metered exactly once from proxy()'s onComplete,
   * including a provider failure before the first chunk (proxy() then
   * rethrows so the controller can send a real HTTP error). Cost is left at
   * 0 for the UsageJob to calculate from the token counts.
   */
  async completeStream(
    dto: ChatCompletionRequestDto,
    ctx: AuthContext,
    response: Response,
    requestId: string,
    xProvider?: string,
    xTag?: string,
    precomputedDecision?: RoutingDecision,
    cacheKey?: string,
    sessionId?: string,
    userLabel?: string,
  ): Promise<void> {
    const { decision, apiKey, adapter } = await this.resolveAdapter(
      dto,
      ctx,
      xProvider,
      xTag,
      precomputedDecision,
    );

    // Middleware already set X-Request-Id; set routing headers before flushHeaders()
    response.setHeader('X-Gateway-Provider', decision.provider);
    response.setHeader('X-Gateway-Model', decision.model);
    if (decision.ruleId) {
      response.setHeader('X-Gateway-Rule-Id', decision.ruleId);
    }

    const gatewayRequest = this.buildGatewayRequest(
      dto,
      ctx,
      decision.model,
      true,
    );
    // Aborted by StreamService when the client disconnects.
    const abortController = new AbortController();
    const chunks = adapter.completeStream(
      gatewayRequest,
      apiKey,
      abortController.signal,
    );

    await this.streamService.proxy({
      chunks,
      response,
      requestId,
      abortController,
      estimatedPromptTokens: adapter.estimateTokens(gatewayRequest.messages),
      onComplete: (outcome: StreamOutcome) => {
        // onComplete is synchronous — cost is calculated by UsageJob (costUsd=0 triggers it)
        const status = STREAM_OUTCOME_STATUS[outcome.outcome];
        this.enqueueUsageJob({
          requestId,
          tenantId: ctx.tenantId,
          apiKeyId: ctx.apiKeyId,
          provider: decision.provider,
          model: decision.model,
          requestedModel: dto.model,
          status,
          cacheHit: false,
          promptTokens: outcome.usage.promptTokens,
          completionTokens: outcome.usage.completionTokens,
          costUsd: 0, // recalculated by UsageJob step 1
          latencyMs: outcome.totalMs,
          ttfbMs: outcome.firstChunkMs,
          stream: true,
          ...(outcome.error !== undefined && {
            errorCode: errorCodeOf(outcome.error),
          }),
          createdAt: new Date().toISOString(),
          sessionId: sessionId ?? randomUUID(),
          userLabel,
        });

        if (outcome.outcome !== 'success') {
          this.logger.warn('Stream ended without success', {
            requestId,
            outcome: outcome.outcome,
            usageSource: outcome.usageSource,
            chunkCount: outcome.chunkCount,
          });
        }

        // stream:true bypasses the interceptor so cacheKey is typically
        // undefined. Never cache a partial (failed or abandoned) stream.
        if (cacheKey && outcome.outcome === 'success') {
          this.enqueueCacheJob({
            cacheKey,
            tenantId: ctx.tenantId,
            provider: decision.provider,
            model: decision.model,
            content: outcome.content,
            promptTokens: outcome.usage.promptTokens,
            completionTokens: outcome.usage.completionTokens,
            ttlSeconds: 3600,
          });
        }
      },
    });
  }
}
