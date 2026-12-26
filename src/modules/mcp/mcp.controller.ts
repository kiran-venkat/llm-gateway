import {
  Controller,
  Delete,
  Get,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request, Response } from 'express';
import { AuthGuard } from '../../common/guards/auth.guard';
import { TenantContext } from '../../common/decorators/tenant-context.decorator';
import { AuthContext } from '../../common/interfaces/auth-context.interface';
import { McpService, jsonRpcError } from './mcp.service';

/**
 * Model Context Protocol endpoint (Streamable HTTP, stateless).
 *
 * POST hands the raw Express req/res to the SDK transport (@Res(), no
 * passthrough: Nest must not serialise a return value). The body is the
 * JSON already parsed by Nest's body parser; no DTO, so the global
 * ValidationPipe does not touch it. GET (standalone SSE stream) and DELETE
 * (session end) do not exist in stateless mode: 405 with a JSON-RPC body,
 * without auth, as they reveal nothing.
 */
@ApiTags('MCP')
@Controller('mcp')
export class McpController {
  constructor(private readonly mcp: McpService) {}

  @ApiOperation({
    summary: 'MCP endpoint (JSON-RPC over Streamable HTTP)',
    description:
      'Model Context Protocol server for the API key\'s tenant: usage, cost, budget and routing tools, plus a two-step set_budget. See README "MCP server".',
  })
  @ApiBearerAuth('api-key')
  @ApiResponse({ status: 200, description: 'JSON-RPC response' })
  @ApiResponse({
    status: 400,
    description: 'A JSON-RPC batch of more than 10 messages',
  })
  @ApiResponse({ status: 401, description: 'Missing or invalid API key' })
  @ApiResponse({
    status: 429,
    description:
      'Over 60 MCP messages a minute for this key (well past it: no audit row)',
  })
  @UseGuards(AuthGuard)
  @Post()
  async post(
    @TenantContext() auth: AuthContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.mcp.handlePost(req, res, auth);
  }

  @ApiOperation({ summary: 'Not supported (stateless MCP server): 405' })
  @Get()
  get(@Res() res: Response): void {
    this.methodNotAllowed(res);
  }

  @ApiOperation({ summary: 'Not supported (stateless MCP server): 405' })
  @Delete()
  remove(@Res() res: Response): void {
    this.methodNotAllowed(res);
  }

  private methodNotAllowed(res: Response): void {
    res
      .status(405)
      .setHeader('Allow', 'POST')
      .json(jsonRpcError(-32000, 'Method not allowed.'));
  }
}
