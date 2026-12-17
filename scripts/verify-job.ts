import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { config } from '../src/config.js';

// Correctness invariants for one bulk job; every column must be true.
// Anti/semi-joins against the real tables, so the planner can hash them (joins between CTEs have no statistics).
export const VERIFY_JOB = `
  WITH j AS (SELECT total, moved, skipped, target_stage_id FROM bulk_jobs WHERE id = $1)
  SELECT
    (SELECT count(*) FROM stage_transitions WHERE bulk_job_id = $1) = j.moved
      AND (SELECT count(DISTINCT opportunity_id) FROM stage_transitions WHERE bulk_job_id = $1) = j.moved AS i1_moved_exactly_once,
    j.moved + j.skipped = j.total AS i2_all_accounted_for,
    NOT EXISTS (
      SELECT 1 FROM stage_transitions t
      WHERE t.bulk_job_id = $1
        AND NOT EXISTS (SELECT 1 FROM bulk_job_items i WHERE i.job_id = $1 AND i.opportunity_id = t.opportunity_id)
    ) AS i3_only_snapshot_touched,
    NOT EXISTS (
      SELECT 1 FROM bulk_job_items i JOIN opportunities o ON o.id = i.opportunity_id
      WHERE i.job_id = $1 AND o.version = i.expected_version + 1 AND o.stage_id <> j.target_stage_id
        AND EXISTS (SELECT 1 FROM stage_transitions t WHERE t.bulk_job_id = $1 AND t.opportunity_id = i.opportunity_id)
    ) AS i4_moved_rows_in_target,
    NOT EXISTS (
      SELECT 1 FROM bulk_job_items i JOIN opportunities o ON o.id = i.opportunity_id
      WHERE i.job_id = $1 AND o.version = i.expected_version
        AND NOT EXISTS (SELECT 1 FROM stage_transitions t WHERE t.bulk_job_id = $1 AND t.opportunity_id = i.opportunity_id)
    ) AS i5_skips_were_edited
  FROM j`;

export type Invariants = Record<string, boolean>;

export async function verifyJob(db: pg.Pool, jobId: string): Promise<Invariants> {
  const client = await db.connect();
  try {
    // A fresh job id is missing from planner stats (estimated at 1 row), which turns nested loops quadratic here.
    await client.query('BEGIN; SET LOCAL enable_nestloop = off');
    const { rows } = await client.query<Invariants>(VERIFY_JOB, [jobId]);
    await client.query('COMMIT');
    if (!rows[0]) throw new Error(`job ${jobId} not found`);
    return rows[0];
  } finally {
    client.release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const jobId = process.argv[2];
  if (!jobId) throw new Error('usage: verify-job.js <jobId>');
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 1 });
  const result = await verifyJob(pool, jobId);
  await pool.end();
  console.table(result);
  if (Object.values(result).some((ok) => !ok)) process.exit(1);
}
