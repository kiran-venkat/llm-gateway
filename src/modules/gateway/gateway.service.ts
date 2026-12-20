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
import { IProviderAdapter } from '../../common/interfaces/provider-adapter.interface';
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
import { UsageRecorder } from '../billing/metering/usage-recorder.service';
import {
  buildUsageEvent,
  MeteredTokens,
  preOutputFailureTokens,
  STREAM_OUTCOME_TO_USAGE_OUTCOME,
  streamTokens,
  toUsdMicros,
} from '../billing/metering/usage-event.mapping';
import { UsageOutcome } from '../billing/metering/usage-event.types';
import {
  ReservationService,
  Reservation,
} from '../billing/reservations/reservation.service';
import { formatCredits } from '../billing/credits.util';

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
  usageEventId: string;
  durationMs: number;
  costUsd: number;
  /** Credit strings for X-Credits-Reserved / X-Credits-Available. */
  credits: CreditHeaders;
}

/** The two credit headers set on a successful gateway response. */
export interface CreditHeaders {
  reserved: string;
  available: string;
}

function creditHeaders(reservation: Reservation): CreditHeaders {
  return {
    reserved: formatCredits(reservation.amountUcr),
    available: formatCredits(reservation.availableUcr),
  };
}

/** The ids RequestIdMiddleware stamped on the request. */
export interface RequestIds {
  /** X-Request-Id as echoed (client's or generated): logs and SSE chunk ids. */
  requestId: string;
  /** Server-generated: requests.id and usage_events.id. */
  usageEventId: string;
  /** The client's own X-Request-Id, if it sent one. Stored, never trusted. */
  clientRequestId?: string;
}

/** What every usage event of one gateway call shares. */
interface MeterContext {
  res: Response;
  ids: RequestIds;
  ctx: AuthContext;
  requestedModel: string;
  stream: boolean;
  occurredAt: Date;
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
    private readonly usageRecorder: UsageRecorder,
    private readonly reservations: ReservationService,
  ) {}

  /**
   * Routing and adapter lookup, before any reservation or provider call. A
   * failure here (routing error, unregistered provider) is metered as
   * provider_error_before_output with 0 tokens, then rethrown.
   */
  private async route(
    dto: ChatCompletionRequestDto,
    ctx: AuthContext,
    meter: MeterContext,
    xProvider?: string,
    xTag?: string,
    precomputedDecision?: RoutingDecision,
  ): Promise<{ decision: RoutingDecision; adapter: IProviderAdapter }> {
    let decision = precomputedDecision;
    try {
      decision ??= await this.routerService.resolve(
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
      );
      const adapter = this.adapterRegistry.get(decision.provider);
      return { decision, adapter };
    } catch (err: unknown) {
      this.recordUsageEvent(
        meter,
        {
          provider: decision?.provider ?? 'unknown',
          model: decision?.model ?? dto.model,
        },
        'provider_error_before_output',
        preOutputFailureTokens(0),
        0,
      );
      throw err;
    }
  }

  /**
   * Provider key lookup, after the reservation. A decrypt failure is metered
   * as provider_error_before_output, so settle releases the reservation.
   */
  private async apiKeyFor(
    decision: RoutingDecision,
    ctx: AuthContext,
    meter: MeterContext,
  ): Promise<string> {
    try {
      return await this.providerConfigsRepo.getDecryptedApiKey(
        ctx.tenantId,
        decision.provider,
      );
    } catch (err: unknown) {
      this.recordUsageEvent(
        meter,
        decision,
        'provider_error_before_output',
        preOutputFailureTokens(0),
        0,
      );
      throw err;
    }
  }

  /**
   * Hand one usage event to UsageRecorder, which writes it after the
   * response has finished. Never throws, never delays the response.
   */
  private recordUsageEvent(
    meter: MeterContext,
    route: { provider: string; model: string },
    outcome: UsageOutcome,
    tokens: MeteredTokens,
    providerCostUsdMicros: number,
  ): void {
    try {
      this.usageRecorder.recordAfterResponse(
        meter.res,
        buildUsageEvent({
          id: meter.ids.usageEventId,
          tenantId: meter.ctx.tenantId,
          apiKeyId: meter.ctx.apiKeyId,
          clientRequestId: meter.ids.clientRequestId,
          provider: route.provider,
          model: route.model,
          requestedModel: meter.requestedModel,
          stream: meter.stream,
          cacheHit: false,
          outcome,
          ...tokens,
          occurredAt: meter.occurredAt,
          providerCostUsdMicros,
        }),
      );
    } catch (err: unknown) {
      this.logger.error('Failed to schedule usage event', {
        usageEventId: meter.ids.usageEventId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** COGS of a finished stream; 0 for pre-output failures or no price. */
  private async streamCostMicros(
    route: { provider: string; model: string },
    outcome: StreamOutcome,
  ): Promise<number> {
    if (outcome.outcome === 'error_before_output') return 0;
    try {
      return toUsdMicros(
        await this.costCalculator.calculateCost(
          route.provider,
          route.model,
          outcome.usage.promptTokens,
          outcome.usage.completionTokens,
        ),
      );
    } catch {
      return 0;
    }
  }

  private buildGatewayRequest(
    dto: ChatCompletionRequestDto,
    ctx: AuthContext,
    model: string,
    stream: boolean,
    maxTokens: number,
  ): GatewayRequest {
    return {
      model,
      messages: dto.messages,
      // The reserved max_tokens: the request's own, or the tenant default (D5).
      maxTokens,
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

  /**
   * Non-streaming path. The caller sends the response; the usage event is
   * written once `res` has finished (see UsageRecorder.recordAfterResponse).
   */
  async complete(
    dto: ChatCompletionRequestDto,
    ctx: AuthContext,
    res: Response,
    ids: RequestIds,
    xProvider?: string,
    xTag?: string,
    precomputedDecision?: RoutingDecision,
    cacheKey?: string,
    sessionId?: string,
    userLabel?: string,
  ): Promise<GatewayCompleteResult> {
    const startMs = Date.now();
    const requestId = ids.requestId;
    const meter: MeterContext = {
      res,
      ids,
      ctx,
      requestedModel: dto.model,
      stream: false,
      occurredAt: new Date(startMs),
    };

    const { decision, adapter } = await this.route(
      dto,
      ctx,
      meter,
      xProvider,
      xTag,
      precomputedDecision,
    );
    // Reserve before the provider call (plan 6a). 402 / 422 are not metered.
    const reservation = await this.reservations.reserve({
      tenantId: ctx.tenantId,
      apiKeyId: ctx.apiKeyId,
      usageEventId: ids.usageEventId,
      provider: decision.provider,
      model: decision.model,
      messages: dto.messages,
      maxTokens: dto.max_tokens,
      at: meter.occurredAt,
    });
    const apiKey = await this.apiKeyFor(decision, ctx, meter);
    const gatewayRequest = this.buildGatewayRequest(
      dto,
      ctx,
      decision.model,
      false,
      reservation.maxOutputTokens,
    );
    let response: GatewayResponse;
    try {
      response = await this.callWithRetry(
        () => adapter.complete(gatewayRequest, apiKey),
        requestId,
      );
    } catch (err: unknown) {
      // Meter the failed call (one job and one event even if callWithRetry
      // tried twice), then rethrow so the controller maps it to an HTTP error.
      const estimatedPromptTokens = adapter.estimateTokens(
        gatewayRequest.messages,
      );
      this.recordUsageEvent(
        meter,
        decision,
        'provider_error_before_output',
        preOutputFailureTokens(estimatedPromptTokens),
        0,
      );
      this.enqueueUsageJob({
        usageEventId: ids.usageEventId,
        clientRequestId: ids.clientRequestId,
        tenantId: ctx.tenantId,
        apiKeyId: ctx.apiKeyId,
        provider: decision.provider,
        model: decision.model,
        requestedModel: dto.model,
        status: 'error',
        cacheHit: false,
        promptTokens: estimatedPromptTokens,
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

    this.recordUsageEvent(
      meter,
      decision,
      'success',
      {
        promptTokens: response.promptTokens,
        completionTokens: response.completionTokens,
        usageSource: 'provider',
      },
      toUsdMicros(costUsd),
    );

    this.enqueueUsageJob({
      usageEventId: ids.usageEventId,
      clientRequestId: ids.clientRequestId,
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
      usageEventId: ids.usageEventId,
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

    return {
      response,
      decision,
      usageEventId: ids.usageEventId,
      durationMs,
      costUsd,
      credits: creditHeaders(reservation),
    };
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
    ids: RequestIds,
    xProvider?: string,
    xTag?: string,
    precomputedDecision?: RoutingDecision,
    cacheKey?: string,
    sessionId?: string,
    userLabel?: string,
  ): Promise<void> {
    const requestId = ids.requestId;
    const meter: MeterContext = {
      res: response,
      ids,
      ctx,
      requestedModel: dto.model,
      stream: true,
      occurredAt: new Date(),
    };
    const { decision, adapter } = await this.route(
      dto,
      ctx,
      meter,
      xProvider,
      xTag,
      precomputedDecision,
    );
    // Reserve before the provider call (plan 6a). 402 / 422 are not metered.
    const reservation = await this.reservations.reserve({
      tenantId: ctx.tenantId,
      apiKeyId: ctx.apiKeyId,
      usageEventId: ids.usageEventId,
      provider: decision.provider,
      model: decision.model,
      messages: dto.messages,
      maxTokens: dto.max_tokens,
      at: meter.occurredAt,
    });
    const apiKey = await this.apiKeyFor(decision, ctx, meter);

    // Middleware already set X-Request-Id; set routing and credit headers before flushHeaders()
    response.setHeader('X-Gateway-Provider', decision.provider);
    response.setHeader('X-Gateway-Model', decision.model);
    if (decision.ruleId) {
      response.setHeader('X-Gateway-Rule-Id', decision.ruleId);
    }
    const credits = creditHeaders(reservation);
    response.setHeader('X-Credits-Reserved', credits.reserved);
    response.setHeader('X-Credits-Available', credits.available);

    const gatewayRequest = this.buildGatewayRequest(
      dto,
      ctx,
      decision.model,
      true,
      reservation.maxOutputTokens,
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
        // Billing event: written after the response has finished (for
        // error_before_output, after the controller's error response).
        void this.streamCostMicros(decision, outcome).then((costMicros) =>
          this.recordUsageEvent(
            meter,
            decision,
            STREAM_OUTCOME_TO_USAGE_OUTCOME[outcome.outcome],
            streamTokens(outcome),
            costMicros,
          ),
        );

        // onComplete is synchronous — cost is calculated by UsageJob (costUsd=0 triggers it)
        const status = STREAM_OUTCOME_STATUS[outcome.outcome];
        this.enqueueUsageJob({
          usageEventId: ids.usageEventId,
          clientRequestId: ids.clientRequestId,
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
            usageEventId: ids.usageEventId,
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
