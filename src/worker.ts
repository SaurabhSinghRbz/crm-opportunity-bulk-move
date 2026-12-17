import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { WorkerModule } from './app.module.js';
import { JobRunner } from './bulk-moves/job-runner.js';
import { config } from './config.js';

const app = await NestFactory.createApplicationContext(WorkerModule, { logger: ['error', 'warn'] });
const runner = app.get(JobRunner);

// NOTIFY wakes idle loops as soon as a job is submitted; polling stays as the fallback.
let listener: pg.Client | undefined;
async function listen(): Promise<void> {
  const client = new pg.Client({ connectionString: config.databaseUrl, application_name: 'worker-listen', keepAlive: true });
  client.on('notification', () => runner.wakeAll());
  client.on('error', (err) => {
    console.error(`[worker] listener lost: ${err.message}`);
    setTimeout(() => void listen().catch(() => undefined), 1_000);
  });
  await client.connect();
  await client.query('LISTEN bulk_jobs');
  listener = client;
}
await listen().catch((err) => console.error(`[worker] LISTEN unavailable, polling only: ${err.message}`));

const shutdown = () => runner.stop();
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

console.log(`worker ready (concurrency=${config.workerConcurrency}, chunk=${config.chunkSize}, wsRowsPerSec=${config.wsRowsPerSec})`);
await runner.run();
await listener?.end().catch(() => undefined);
await app.close();
console.log('worker stopped');
