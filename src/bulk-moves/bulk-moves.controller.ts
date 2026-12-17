import { Body, Controller, Get, Headers, HttpCode, Inject, NotFoundException, Param, Post, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { parse, UUID_RE, Workspace } from '../common/http.js';
import { BulkMovesService } from './bulk-moves.service.js';
import { bulkMoveSchema, idempotencyKey } from './schemas.js';

@Controller('bulk-moves')
export class BulkMovesController {
  constructor(@Inject(BulkMovesService) private readonly svc: BulkMovesService) {}

  /** Replays return 202 with the same job, never 409: a retry is the same request, not a conflict. */
  @Post()
  @HttpCode(202)
  async submit(
    @Workspace() ws: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.svc.submit(ws, parse(idempotencyKey, key), parse(bulkMoveSchema, body));
    if (result.replayed) reply.header('idempotent-replayed', 'true');
    return result.handle;
  }

  @Get(':id')
  progress(@Workspace() ws: string, @Param('id') id: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('bulk move not found');
    return this.svc.progress(ws, id.toLowerCase());
  }
}
