import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Request } from 'express';
import { AppConfigService } from '../../config/config.service';

/**
 * Gateway-path limits for public demo tenants (req.tenant.isDemo, set by
 * AuthGuard). Runs after AuthGuard and before RateLimitGuard, so a refused
 * request uses no RPM slot. Other tenants pass untouched.
 *   - model must be in DEMO_ALLOWED_MODELS (403 model_not_allowed);
 *   - X-Provider, if sent, must be the demo provider (403 provider_not_allowed);
 *   - max_tokens is set to DEMO_MAX_TOKENS when absent or larger. The
 *     reservation and the provider call both use that value, so the clamp
 *     bounds spend and output alike.
 * Guards run before validation, so non-numeric max_tokens is left for the
 * ValidationPipe to reject.
 */
@Injectable()
export class DemoLimitsGuard implements CanActivate {
  constructor(private readonly config: AppConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    if (req.tenant?.isDemo !== true) return true;

    const cfg = this.config.getDemoConfig();
    const body = (req.body ?? {}) as Record<string, unknown>;

    const model = typeof body['model'] === 'string' ? body['model'] : '';
    if (!cfg.allowedModels.includes(model)) {
      throw new ForbiddenException({
        error: 'model_not_allowed',
        message: `The demo key can call only: ${cfg.allowedModels.join(', ')}`,
        allowed_models: cfg.allowedModels,
      });
    }

    const xProvider = req.headers['x-provider'];
    if (xProvider !== undefined && xProvider !== cfg.provider) {
      throw new ForbiddenException({
        error: 'provider_not_allowed',
        message: `The demo key can use only the ${cfg.provider} provider`,
      });
    }

    const maxTokens = body['max_tokens'];
    if (
      maxTokens === undefined ||
      maxTokens === null ||
      (typeof maxTokens === 'number' && maxTokens > cfg.maxTokens)
    ) {
      body['max_tokens'] = cfg.maxTokens;
      req.body = body;
    }
    return true;
  }
}
