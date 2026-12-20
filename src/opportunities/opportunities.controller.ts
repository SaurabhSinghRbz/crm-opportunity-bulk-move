import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import { parse, Workspace } from '../common/http.js';
import { OpportunitiesService } from './opportunities.service.js';
import { createSchema, idParam, ifMatchHeader, listQuery, moveSchema } from './schemas.js';

@Controller()
export class OpportunitiesController {
  constructor(@Inject(OpportunitiesService) private readonly svc: OpportunitiesService) {}

  @Post('opportunities')
  @HttpCode(201)
  create(@Workspace() ws: string, @Body() body: unknown) {
    return this.svc.create(ws, parse(createSchema, body));
  }

  @Patch('opportunities/:id/stage')
  move(@Workspace() ws: string, @Param('id') id: string, @Body() body: unknown, @Headers('if-match') ifMatch?: string) {
    const { stageId } = parse(moveSchema, body);
    return this.svc.move(ws, parse(idParam, id), stageId, parse(ifMatchHeader, ifMatch) ?? null);
  }

  // The workspace's pipeline, so clients can discover stage ids for moves and bulk filters.
  @Get('stages')
  stages(@Workspace() ws: string) {
    return this.svc.stages(ws);
  }

  @Get('stages/:stageId/opportunities')
  list(@Workspace() ws: string, @Param('stageId') stageId: string, @Query() query: unknown) {
    const { cursor, limit } = parse(listQuery, query);
    return this.svc.list(ws, parse(idParam, stageId), cursor, limit);
  }
}
