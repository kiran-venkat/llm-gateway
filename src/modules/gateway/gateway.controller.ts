import {
  Body,
  Controller,
  HttpException,
  HttpStatus,
  Logger,
  Post,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
  Headers,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { AuthGuard } from '../../common/guards/auth.guard';
import { RateLimitGuard } from '../../common/guards/rate-limit.guard';
import { DemoLimitsGuard } from '../demo/demo-limits.guard';
import { TenantContext } from '../../common/decorators/tenant-context.decorator';
import { AuthContext } from '../../common/interfaces/auth-context.interface';
import { RateLimitResult } from '../../common/interfaces/rate-limit-result.interface';
import { GatewayError } from '../../common/dto/gateway-error.dto';
import { ProviderNotFoundError } from '../providers/registry/adapter.registry';
import { GatewayService, RequestIds } from './gateway.service';
import { ChatCompletionRequestDto } from './dto/chat-completion-request.dto';
import { ChatCompletionResponseDto } from './dto/chat-completion-response.dto';
import { CacheInterceptor } from '../cache/cache.interceptor';

function isGatewayError(err: unknown): err is GatewayError {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    'statusCode' in err
  );
}

function handleError(err: unknown, logger: Logger): never {
  // Typed billing rejections (402 insufficient_credits, 422 model_not_priced)
  // carry their own structured body and status.
  if (err instanceof HttpException) {
    throw err;
  }
  if (err instanceof ProviderNotFoundError) {
    throw new HttpException(err.message, HttpStatus.NOT_FOUND);
  }
  if (isGatewayError(err)) {
    throw new HttpException(
      { code: err.code, message: err.message, retryable: err.retryable },
      err.statusCode,
    );
  }
  logger.error('Unhandled gateway error', err);
  throw new HttpException(
    'Internal gateway error',
    HttpStatus.INTERNAL_SERVER_ERROR,
  );
}

/**
 * Attach X-RateLimit-* headers to the response from the rate limit result
 * stored on the request by RateLimitGuard.  Called on both streaming and
 * non-streaming paths before any bytes are written to the client.
 */
function applyRateLimitHeaders(
  res: Response,
  rateLimit?: RateLimitResult,
): void {
  if (!rateLimit) return;
  res.setHeader('X-RateLimit-Limit-Rpm', rateLimit.limit);
  res.setHeader('X-RateLimit-Remaining-Rpm', rateLimit.remaining);
  res.setHeader(
    'X-RateLimit-Reset',
    Math.floor(rateLimit.resetAt.getTime() / 1000),
  );
}

@ApiTags('Gateway')
@ApiBearerAuth('api-key')
@Controller('v1/chat/completions')
// DemoLimitsGuard: model allowlist + max_tokens cap for demo tenants only.
@UseGuards(AuthGuard, DemoLimitsGuard, RateLimitGuard)
@UseInterceptors(CacheInterceptor)
export class GatewayController {
  private readonly logger = new Logger(GatewayController.name);

  constructor(private readonly gatewayService: GatewayService) {}

  /**
   * POST /v1/chat/completions
   *
   * Uses @Res() without passthrough so we control the response for both paths.
   * RequestIdMiddleware has already stamped req.requestId / X-Request-Id and
   * the server-generated req.usageEventId / X-Usage-Event-Id before this
   * handler runs. GatewayService meters the call with usageEventId; the
   * usage event is written only after the response has finished.
   * RateLimitGuard has already attached req.rateLimit (if a provider config
   * exists) which we echo as X-RateLimit-* headers on every successful response.
   */
  @ApiOperation({
    summary: 'Chat completion',
    description:
      'OpenAI-compatible chat completion endpoint. Routes to OpenAI, Anthropic, or Gemini ' +
      'based on the model name. Supports streaming (SSE) and response caching.\n\n' +
      '**x-user-id header:** Optional opaque token for per-user tracing. ' +
      'Must be pseudonymized before sending — do not pass real user identifiers ' +
      '(email, name, phone number). Stored verbatim in request_spans.',
  })
  @ApiBody({ type: ChatCompletionRequestDto })
  @ApiResponse({
    status: 200,
    description: 'Successful completion or SSE stream',
  })
  @ApiResponse({ status: 401, description: 'Invalid or missing API key' })
  @ApiResponse({
    status: 402,
    description:
      'insufficient_credits: the wallet cannot cover the reservation. Not metered; no provider call',
  })
  @ApiResponse({
    status: 422,
    description:
      'model_not_priced: no price for the resolved model. Not metered; no provider call',
  })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded (RPM or TPM)' })
  @Post()
  async chatCompletion(
    @Body() dto: ChatCompletionRequestDto,
    @TenantContext() ctx: AuthContext,
    @Req() req: Request,
    @Headers('x-provider') xProvider?: string,
    @Headers('x-tag') xTag?: string,
    @Headers('x-session-id') xSessionId?: string,
    // x-user-id must be an opaque token. Callers must pseudonymize before sending.
    @Headers('x-user-id') xUserLabel?: string,
    @Res() res?: Response,
  ): Promise<void> {
    const ids: RequestIds = {
      requestId: req.requestId,
      usageEventId: req.usageEventId,
      clientRequestId: req.clientRequestId,
    };

    // ── Streaming path ───────────────────────────────────────────────────────
    if (dto.stream) {
      res!.status(HttpStatus.OK);
      // Rate-limit headers must be set before flushHeaders() inside completeStream.
      applyRateLimitHeaders(res!, req.rateLimit);
      try {
        await this.gatewayService.completeStream(
          dto,
          ctx,
          res!,
          ids,
          xProvider,
          xTag,
          req.routingDecision,
          req.cacheKey,
          xSessionId,
          xUserLabel,
        );
      } catch (err: unknown) {
        // StreamService defers flushHeaders() until the first chunk, so a
        // provider failure before any output arrives here with nothing sent
        // and becomes a real HTTP error. Once headers are out, the status
        // cannot change; StreamService handles those errors in-band.
        if (res!.headersSent) {
          this.logger.error('Stream error after headers were sent', err);
          return;
        }
        handleError(err, this.logger);
      }
      return;
    }

    // ── Non-streaming path ───────────────────────────────────────────────────
    let result: Awaited<ReturnType<GatewayService['complete']>>;
    try {
      result = await this.gatewayService.complete(
        dto,
        ctx,
        res!,
        ids,
        xProvider,
        xTag,
        req.routingDecision,
        req.cacheKey,
        xSessionId,
        xUserLabel,
      );
    } catch (err: unknown) {
      handleError(err, this.logger);
    }

    const { response, decision } = result!;

    const payload: ChatCompletionResponseDto = {
      id: `chatcmpl-${randomUUID()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: response.model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: response.content },
          finish_reason: response.finishReason,
        },
      ],
      usage: {
        prompt_tokens: response.promptTokens,
        completion_tokens: response.completionTokens,
        total_tokens: response.totalTokens,
      },
    };

    res!.status(HttpStatus.OK);
    res!.setHeader('X-Gateway-Provider', decision.provider);
    res!.setHeader('X-Gateway-Model', decision.model);
    if (decision.ruleId) {
      res!.setHeader('X-Gateway-Rule-Id', decision.ruleId);
    }
    applyRateLimitHeaders(res!, req.rateLimit);
    res!.setHeader('X-Credits-Reserved', result!.credits.reserved);
    res!.setHeader('X-Credits-Available', result!.credits.available);
    res!.json(payload);
  }
}
