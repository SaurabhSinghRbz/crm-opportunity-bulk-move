import { HttpException, Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type pg from 'pg';
import { config } from '../config.js';
import { PG } from '../db/db.module.js';
import { pgCode } from '../db/pg-errors.js';
import { type BulkMoveRequest, requestHash, snapshotQuery } from './schemas.js';

// set_config(..., true) is SET LOCAL. The advisory lock serializes snapshot work per workspace,
// so one tenant holds at most one API connection doing heavy submits.
const BEGIN_SUBMIT = `SELECT set_config('statement_timeout', '10s', true), pg_advisory_xact_lock(hashtextextended($1, 0))`;

const INSERT_JOB = `
  INSERT INTO bulk_jobs (workspace_id, idempotency_key, request_hash, target_stage_id, filter)
  VALUES ($1, $2, $3, $4, $5)
  ON CONFLICT (workspace_id, idempotency_key) DO NOTHING
  RETURNING id`;

const FINALIZE = `
  WITH u AS (
    UPDATE bulk_jobs
    SET total = $2,
        status = CASE WHEN $2 = 0 THEN 'completed' ELSE 'queued' END::job_status,
        finished_at = CASE WHEN $2 = 0 THEN now() END
    WHERE id = $1
    RETURNING id, status, total
  )
  SELECT id, status, total, pg_notify('bulk_jobs', '') FROM u`;

const FIND_BY_KEY = `SELECT id, status, total, request_hash FROM bulk_jobs WHERE workspace_id = $1 AND idempotency_key = $2`;

const PROGRESS = `
  SELECT j.id, j.status, j.total, j.moved, j.skipped, j.attempts, j.last_error, j.target_stage_id, j.filter,
         j.created_at, j.started_at, j.last_progress_at, j.next_run_at, j.finished_at, now() AS db_now,
         EXISTS (SELECT 1 FROM bulk_jobs r
                 WHERE r.workspace_id = j.workspace_id AND r.status = 'running' AND r.id <> j.id) AS ws_busy
  FROM bulk_jobs j
  WHERE j.id = $1 AND j.workspace_id = $2`;

type JobRow = { id: string; status: string; total: number };
type Handle = { jobId: string; status: string; total: number; statusUrl: string };

type ProgressRow = JobRow & {
  moved: number;
  skipped: number;
  attempts: number;
  last_error: string | null;
  target_stage_id: number;
  filter: unknown;
  created_at: Date;
  started_at: Date | null;
  last_progress_at: Date | null;
  next_run_at: Date;
  finished_at: Date | null;
  db_now: Date;
  ws_busy: boolean;
};

const handle = (j: JobRow): Handle => ({ jobId: j.id, status: j.status, total: j.total, statusUrl: `/bulk-moves/${j.id}` });

@Injectable()
export class BulkMovesService {
  constructor(@Inject(PG) private readonly db: pg.Pool) {}

  async submit(ws: string, key: string, req: BulkMoveRequest): Promise<{ handle: Handle; replayed: boolean }> {
    const hash = requestHash(req);
    // A winner that rolled back (e.g. over the limit) frees the key; the next pass inserts or rejects the same way.
    for (let pass = 0; pass < 3; pass++) {
      const created = await this.tryCreate(ws, key, hash, req);
      if (created) return { handle: handle(created), replayed: false };

      const { rows } = await this.db.query<JobRow & { request_hash: Buffer }>(FIND_BY_KEY, [ws, key]);
      const existing = rows[0];
      if (!existing) continue;
      if (!existing.request_hash.equals(hash)) {
        throw new UnprocessableEntityException('Idempotency-Key was already used with a different request body');
      }
      return { handle: handle(existing), replayed: true };
    }
    throw new Error('idempotent submit did not converge');
  }

  /** Returns the new job, or null when the key already exists (the caller replays it). */
  private async tryCreate(ws: string, key: string, hash: Buffer, req: BulkMoveRequest): Promise<JobRow | null> {
    const client = await this.db.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      await client.query(BEGIN_SUBMIT, [ws]);
      const job = await client.query<{ id: string }>(INSERT_JOB, [ws, key, hash, req.targetStageId, req.filter]);
      if (!job.rowCount) {
        await client.query('ROLLBACK');
        return null;
      }
      const jobId = job.rows[0].id;
      const snapshot = snapshotQuery(jobId, ws, req, config.maxBulk + 1);
      const inserted = (await client.query(snapshot.sql, snapshot.params)).rowCount ?? 0;
      if (inserted > config.maxBulk) {
        await client.query('ROLLBACK');
        throw new UnprocessableEntityException(`filter matches more than ${config.maxBulk} opportunities; narrow it`);
      }
      const { rows } = await client.query<JobRow>(FINALIZE, [jobId, inserted]);
      await client.query('COMMIT');
      return rows[0];
    } catch (err) {
      broken = err as Error;
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release(broken && isBrokenConnection(broken) ? broken : undefined);
    }
  }

  async progress(ws: string, jobId: string) {
    const { rows } = await this.db.query<ProgressRow>(PROGRESS, [jobId, ws]);
    const j = rows[0];
    if (!j) throw new NotFoundException('bulk move not found');

    const processed = j.moved + j.skipped;
    const elapsedS = j.started_at && j.last_progress_at ? (j.last_progress_at.getTime() - j.started_at.getTime()) / 1000 : 0;
    const ratePerSec = elapsedS > 0 ? Math.round(processed / elapsedS) : null;
    return {
      jobId: j.id,
      status: j.status,
      health: health(j),
      targetStageId: j.target_stage_id,
      filter: j.filter,
      total: j.total,
      moved: j.moved,
      skipped: j.skipped,
      remaining: j.total - processed,
      percent: j.total ? Math.floor((processed * 1000) / j.total) / 10 : 100,
      ratePerSec,
      etaSeconds: ratePerSec && j.status === 'running' ? Math.ceil((j.total - processed) / ratePerSec) : null,
      attempts: j.attempts,
      lastError: j.last_error,
      waitingForWorkspaceSlot: j.status === 'queued' && j.ws_busy,
      createdAt: j.created_at,
      startedAt: j.started_at,
      lastProgressAt: j.last_progress_at,
      nextRunAt: j.next_run_at,
      finishedAt: j.finished_at,
    };
  }
}

/** Network/driver failures poison the connection; server errors and our own 4xx do not. */
const isBrokenConnection = (err: Error) => !(err instanceof HttpException) && pgCode(err) === undefined;

/** Derived, never stored: stalled means work is due but nothing has committed for STALL_AFTER_S. */
function health(j: ProgressRow): string {
  if (j.status === 'completed' || j.status === 'failed') return j.status;
  const now = j.db_now.getTime();
  const due = j.next_run_at.getTime() <= now;
  if (j.attempts > 0 && !due) return 'retrying';
  const stallMs = config.stallAfterS * 1000;
  if (j.status === 'queued') return !j.ws_busy && due && now - j.created_at.getTime() > stallMs ? 'stalled' : 'queued';
  const lastMove = (j.last_progress_at ?? j.started_at ?? j.created_at).getTime();
  return due && now - Math.max(lastMove, j.next_run_at.getTime()) > stallMs ? 'stalled' : 'progressing';
}
