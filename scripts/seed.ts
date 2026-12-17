import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { config } from '../src/config.js';

export const STAGE_NAMES = [
  'New Lead', 'Contacted', 'Qualified', 'Demo Scheduled', 'Proposal Sent', 'Negotiation',
  'Contract Sent', 'Verbal Commit', 'Closed Won', 'Closed Lost', 'On Hold', 'Nurture',
];
// Uneven stage distribution (%). Only the first 11 cumulative bounds are needed by width_bucket.
const WEIGHTS = [22, 16, 13, 11, 9, 8, 6, 5, 4, 3, 2, 1];
const BOUNDS = WEIGHTS.slice(0, -1).map((_, i) => WEIGHTS.slice(0, i + 1).reduce((a, b) => a + b, 0) / 100);

export const LARGE_WS = '00000000-0000-4000-8000-000000000001';
export const SMALL_WS: [string, number][] = [
  ['00000000-0000-4000-8000-000000000002', 2_000],
  ['00000000-0000-4000-8000-000000000003', 2_500],
  ['00000000-0000-4000-8000-000000000004', 3_000],
  ['00000000-0000-4000-8000-000000000005', 2_000],
  ['00000000-0000-4000-8000-000000000006', 3_000],
];

const INSERT_STAGES = `
  WITH s AS (
    INSERT INTO stages (workspace_id, position, name, outcome)
    SELECT $1, p::smallint, n, CASE n WHEN 'Closed Won' THEN 'won' WHEN 'Closed Lost' THEN 'lost' ELSE 'none' END
    FROM unnest($2::text[]) WITH ORDINALITY AS t(n, p)
    RETURNING id, position
  )
  SELECT array_agg(id ORDER BY position) AS ids FROM s`;

// Status follows the stage: closed stages carry their outcome, every other stage is still open.
const WON = STAGE_NAMES.indexOf('Closed Won');
const LOST = STAGE_NAMES.indexOf('Closed Lost');

// The LATERAL references g so its volatile random() calls run per row, not once. b is the 0-based stage index.
const INSERT_OPPORTUNITIES = `
  INSERT INTO opportunities (workspace_id, stage_id, name, value_cents, status, owner_id, created_at, updated_at)
  SELECT $1::uuid,
         ($2::int[])[x.b + 1],
         'Deal ' || g,
         (1000 * exp(random() * ln(10000)))::bigint,
         (CASE x.b WHEN ${WON} THEN 'won' WHEN ${LOST} THEN 'lost' ELSE 'open' END)::opp_status,
         md5($1::uuid::text || (1 + floor(random() * 50))::int)::uuid,
         x.c,
         x.c + random() * (now() - x.c)
  FROM generate_series(1, $4::int) g,
       LATERAL (SELECT g AS _, width_bucket(random(), $3::float8[]) AS b, now() - random() * interval '548 days' AS c) x`;

/** Creates 12 stages and n opportunities for one workspace. Returns stage ids in pipeline order. */
export async function seedWorkspace(client: pg.ClientBase, ws: string, n: number): Promise<number[]> {
  const { rows } = await client.query<{ ids: number[] }>(INSERT_STAGES, [ws, STAGE_NAMES]);
  await client.query(INSERT_OPPORTUNITIES, [ws, rows[0].ids, BOUNDS, n]);
  return rows[0].ids;
}

async function seed(size: 'small' | 'large'): Promise<void> {
  const plan: [string, number][] = size === 'large' ? [[LARGE_WS, 500_000]] : SMALL_WS;
  const client = new pg.Client({ connectionString: config.databaseUrl });
  await client.connect();
  try {
    await client.query('SELECT setseed(0.42)');
    for (const [ws, n] of plan) {
      const { rowCount } = await client.query('SELECT 1 FROM stages WHERE workspace_id = $1 LIMIT 1', [ws]);
      if (rowCount) {
        console.log(`workspace ${ws} already seeded, skipping`);
        continue;
      }
      const started = Date.now();
      await client.query('BEGIN');
      await seedWorkspace(client, ws, n);
      await client.query('COMMIT');
      console.log(`seeded ${ws}: ${n} opportunities in ${Date.now() - started} ms`);
    }
    await client.query('ANALYZE');
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const size = process.argv[2];
  if (size !== 'small' && size !== 'large') throw new Error('usage: seed.js small|large');
  await seed(size);
}
