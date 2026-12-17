import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { config } from '../config.js';
import { PG } from '../db/db.module.js';
import { isConstraint, isTransient, pgCode } from '../db/pg-errors.js';
import { CHUNK, CLAIM, FAIL, NEXT_DUE } from './worker.sql.js';

type Claimed = { id: string; workspace_id: string; target_stage_id: number; cursor_id: number };

const paceSeconds = () => (config.wsRowsPerSec > 0 ? config.chunkSize / config.wsRowsPerSec : 0);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

@Injectable()
export class JobRunner {
  private stopping = false;
  private readonly sleepers = new Set<() => void>();
  private chunksCommitted = 0;
  private faultsInjected = 0;

  constructor(@Inject(PG) private readonly db: pg.Pool) {}

  run(): Promise<void[]> {
    return Promise.all(Array.from({ length: config.workerConcurrency }, (_, i) => this.loop(i)));
  }

  /** Finish in-flight chunks, then let the loops exit. */
  stop(): void {
    this.stopping = true;
    this.wakeAll();
  }

  wakeAll(): void {
    for (const wake of [...this.sleepers]) wake();
  }

  private async loop(n: number): Promise<void> {
    let failures = 0;
    while (!this.stopping) {
      try {
        const waitMs = await this.tick();
        failures = 0;
        if (waitMs > 0) await this.sleep(waitMs);
      } catch (err) {
        // Database unreachable: the job stays claimable, so back off locally and try again.
        failures++;
        console.error(`[worker:${n}] ${(err as Error).message}`);
        await this.sleep(Math.min(5_000, 100 * 2 ** failures));
      }
    }
  }

  /** Processes one chunk. Returns 0 after work, or how long to sleep when nothing was due. */
  private async tick(): Promise<number> {
    const client = await this.db.connect();
    let job: Claimed | undefined;
    let error: unknown;
    try {
      await client.query('BEGIN');
      job = (await client.query<Claimed>(CLAIM)).rows[0];
      if (!job) {
        const { rows } = await client.query<{ wait_ms: number | null }>(NEXT_DUE);
        await client.query('COMMIT');
        return clamp(rows[0].wait_ms ?? config.idlePollMs, 5, config.idlePollMs);
      }
      await this.injectFault(client);
      await client.query(CHUNK, [job.id, job.cursor_id, config.chunkSize, job.target_stage_id, job.workspace_id, paceSeconds()]);
      if (++this.chunksCommitted === config.faultKillAfterChunks) process.kill(process.pid, 'SIGKILL');
      await client.query('COMMIT');
      return 0;
    } catch (err) {
      error = err;
      await client.query('ROLLBACK').catch(() => undefined);
      // A lost race to start a second job in the same workspace is not a job failure.
      if (!job || isConstraint(err, 'bulk_jobs_one_running_per_ws')) {
        if (job) return 0;
        throw err;
      }
      await this.recordFailure(job.id, err);
      return 0;
    } finally {
      client.release(error !== undefined && pgCode(error) === undefined ? (error as Error) : undefined);
    }
  }

  private async recordFailure(jobId: string, err: unknown): Promise<void> {
    const message = `${pgCode(err) ?? 'conn'}: ${(err as Error).message}`.slice(0, 500);
    const permanent = !isTransient(err);
    console.error(`[worker] job ${jobId} chunk failed (${permanent ? 'permanent' : 'transient'}): ${message}`);
    await this.db.query(FAIL, [jobId, message, config.backoffBaseS, config.backoffCapS, permanent, config.maxAttempts]);
  }

  /** Test hook: raise a real Postgres error with the configured SQLSTATE inside the chunk transaction. */
  private async injectFault(client: pg.PoolClient): Promise<void> {
    if (!/^[0-9A-Z]{5}$/.test(config.faultError) || this.faultsInjected >= config.faultErrorTimes) return;
    this.faultsInjected++;
    await client.query(`DO $$ BEGIN RAISE EXCEPTION 'injected fault' USING ERRCODE = '${config.faultError}'; END $$`);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.sleepers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.sleepers.add(wake);
    });
  }
}
