import {
  Body,
  CanActivate,
  Controller,
  HttpCode,
  HttpStatus,
  Injectable,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { DemoService } from './demo.service';
import {
  CreateDemoSessionDto,
  DemoSessionResponse,
} from './dto/create-demo-session.dto';
import { clientIp } from './demo-ip.util';

/**
 * 404 before validation when DEMO_MODE is off, so the endpoint looks absent
 * whatever the body (guards run before pipes).
 */
@Injectable()
export class DemoEnabledGuard implements CanActivate {
  constructor(private readonly demo: DemoService) {}

  canActivate(): boolean {
    this.demo.assertEnabled();
    return true;
  }
}

@ApiTags('Demo')
@Controller('api/v1/demo')
export class DemoController {
  constructor(private readonly demo: DemoService) {}

  @ApiOperation({
    summary: 'Start a public demo session (no auth; Cloudflare Turnstile)',
    description:
      'Creates a throwaway demo tenant with a small prepaid credit grant, Gemini-only models, ' +
      'low rate limits and an API key that expires after DEMO_KEY_TTL_MINUTES. ' +
      'Only when DEMO_MODE=true (otherwise 404).',
  })
  @ApiResponse({ status: 201, description: 'Session created' })
  @ApiResponse({ status: 403, description: 'bot_check_failed' })
  @ApiResponse({ status: 429, description: 'demo_ip_limit / demo_daily_limit' })
  @ApiResponse({
    status: 503,
    description: 'demo_disabled (kill switch) / bot_check_unavailable',
  })
  @UseGuards(DemoEnabledGuard)
  @Post('session')
  @HttpCode(HttpStatus.CREATED)
  async createSession(
    @Body() dto: CreateDemoSessionDto,
    @Req() req: Request,
  ): Promise<DemoSessionResponse> {
    return this.demo.createSession(dto.turnstileToken, clientIp(req));
  }
}
