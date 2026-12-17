import { statusIn } from '../opportunities/status.sql.js';

// Least-recently-served job first gives round-robin across workspaces. A queued job is eligible only as its workspace's
// oldest active job (FIFO even when SKIP LOCKED hides the head); bulk_jobs_one_running_per_ws enforces one running job.
export const CLAIM = `
  SELECT j.id, j.workspace_id, j.target_stage_id, j.cursor_id
  FROM bulk_jobs j
  WHERE j.status IN ('queued', 'running') AND j.next_run_at <= now()
    AND (j.status = 'running' OR NOT EXISTS (
          SELECT 1 FROM bulk_jobs r
          WHERE r.workspace_id = j.workspace_id AND r.status IN ('queued', 'running')
            AND (r.status = 'running' OR (r.created_at, r.id) < (j.created_at, j.id))))
  ORDER BY j.last_progress_at NULLS FIRST, j.created_at
  LIMIT 1
  FOR UPDATE SKIP LOCKED`;

/** On a miss: how long until the earliest paced/backed-off job becomes due. */
export const NEXT_DUE = `
  SELECT ceil(extract(epoch FROM min(next_run_at) - now()) * 1000)::int AS wait_ms
  FROM bulk_jobs
  WHERE status IN ('queued', 'running') AND next_run_at > now()`;

// One statement moves the chunk, writes history, advances the cursor and counters, and paces the job.
// version = expected_version is the collision rule: any edit after submission wins and the row is skipped.
export const CHUNK = `
  WITH batch AS (
    SELECT opportunity_id, expected_version
    FROM bulk_job_items
    WHERE job_id = $1 AND opportunity_id > $2
    ORDER BY opportunity_id
    LIMIT $3
  ), moved AS (
    UPDATE opportunities o
    SET stage_id = $4, status = ${statusIn('$4', '$5', 'o.status')}, version = o.version + 1, updated_at = now()
    FROM batch b
    -- No workspace_id predicate: items were snapshotted per workspace, and it offered the planner a whole-tenant scan
    -- whenever stats were missing (new tenant: rows=1), turning 500 pk lookups into a 31k x 500 nested loop.
    WHERE o.id = b.opportunity_id AND o.version = b.expected_version
    RETURNING o.id, OLD.stage_id AS from_stage
  ), ins AS (
    INSERT INTO stage_transitions (workspace_id, opportunity_id, from_stage_id, to_stage_id, bulk_job_id)
    SELECT $5, id, from_stage, $4, $1 FROM moved
  ), c AS (
    SELECT (SELECT count(*) FROM batch)::int AS b,
           (SELECT count(*) FROM moved)::int AS m,
           (SELECT max(opportunity_id) FROM batch) AS last
  )
  UPDATE bulk_jobs j SET
    cursor_id        = coalesce(c.last, j.cursor_id),
    moved            = j.moved + c.m,
    skipped          = j.skipped + c.b - c.m,
    status           = CASE WHEN j.moved + j.skipped + c.b >= j.total THEN 'completed' ELSE 'running' END::job_status,
    finished_at      = CASE WHEN j.moved + j.skipped + c.b >= j.total THEN now() END,
    started_at       = coalesce(j.started_at, now()),
    last_progress_at = now(),
    next_run_at      = now() + make_interval(secs => $6::float8),
    attempts         = 0,
    last_error       = NULL
  FROM c
  WHERE j.id = $1
  RETURNING j.status, j.moved, j.skipped, j.total`;

// Exponential backoff with equal jitter, computed from the durable attempt count so it holds across workers.
export const FAIL = `
  UPDATE bulk_jobs SET
    attempts    = attempts + 1,
    last_error  = $2,
    next_run_at = now() + least($4::float8, $3::float8 * 2 ^ attempts) * (0.5 + random() / 2) * interval '1 second',
    status      = CASE WHEN $5::boolean OR attempts + 1 >= $6::int THEN 'failed'::job_status ELSE status END,
    finished_at = CASE WHEN $5::boolean OR attempts + 1 >= $6::int THEN now() END
  WHERE id = $1`;
