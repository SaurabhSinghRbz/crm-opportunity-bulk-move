import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { BulkMovesController } from './bulk-moves/bulk-moves.controller.js';
import { BulkMovesService } from './bulk-moves/bulk-moves.service.js';
import { JobRunner } from './bulk-moves/job-runner.js';
import { ErrorFilter } from './common/http.js';
import { config } from './config.js';
import { DbModule } from './db/db.module.js';
import { OpportunitiesController } from './opportunities/opportunities.controller.js';
import { OpportunitiesService } from './opportunities/opportunities.service.js';

@Module({
  imports: [DbModule.forRole('api', config.apiPoolMax)],
  controllers: [OpportunitiesController, BulkMovesController],
  providers: [OpportunitiesService, BulkMovesService, { provide: APP_FILTER, useClass: ErrorFilter }],
})
export class ApiModule {}

@Module({
  imports: [DbModule.forRole('worker', config.workerConcurrency)],
  providers: [JobRunner],
})
export class WorkerModule {}
