import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { config } from '../src/config.js';

// Correctness invariants for one bulk job; every column must be true.
export const VERIFY_JOB = `
  WITH j AS (SELECT total, moved, skipped, target_stage_id FROM bulk_jobs WHERE id = $1),
  t AS (SELECT opportunity_id FROM stage_transitions WHERE bulk_job_id = $1),
  i AS (
    SELECT i.opportunity_id, i.expected_version, o.version, o.stage_id, tm.opportunity_id IS NOT NULL AS moved
    FROM bulk_job_items i
    JOIN opportunities o ON o.id = i.opportunity_id
    LEFT JOIN (SELECT DISTINCT opportunity_id FROM t) tm ON tm.opportunity_id = i.opportunity_id
    WHERE i.job_id = $1
  )
  SELECT
    (SELECT count(*) FROM t) = j.moved
      AND (SELECT count(DISTINCT opportunity_id) FROM t) = j.moved                         AS i1_moved_exactly_once,
    j.moved + j.skipped = j.total                                                           AS i2_all_accounted_for,
    NOT EXISTS (SELECT 1 FROM t LEFT JOIN i USING (opportunity_id) WHERE i.version IS NULL) AS i3_only_snapshot_touched,
    NOT EXISTS (SELECT 1 FROM i WHERE moved AND version = expected_version + 1
                                  AND stage_id <> j.target_stage_id)                        AS i4_moved_rows_in_target,
    NOT EXISTS (SELECT 1 FROM i WHERE NOT moved AND version = expected_version)            AS i5_skips_were_edited
  FROM j`;

export type Invariants = Record<string, boolean>;

export async function verifyJob(db: pg.Pool | pg.ClientBase, jobId: string): Promise<Invariants> {
  const { rows } = await db.query<Invariants>(VERIFY_JOB, [jobId]);
  if (!rows[0]) throw new Error(`job ${jobId} not found`);
  return rows[0];
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const jobId = process.argv[2];
  if (!jobId) throw new Error('usage: verify-job.js <jobId>');
  const client = new pg.Client({ connectionString: config.databaseUrl });
  await client.connect();
  const result = await verifyJob(client, jobId);
  await client.end();
  console.table(result);
  if (Object.values(result).some((ok) => !ok)) process.exit(1);
}
