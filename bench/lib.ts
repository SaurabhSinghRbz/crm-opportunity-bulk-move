import pg from 'pg';
import { config } from '../src/config.js';

export const API = process.env.API_URL ?? 'http://localhost:3000';
export const db = new pg.Pool({ connectionString: config.databaseUrl, max: 4 });

export async function stageIds(ws: string): Promise<number[]> {
  const { rows } = await db.query<{ id: number }>('SELECT id FROM stages WHERE workspace_id = $1 ORDER BY position', [ws]);
  if (!rows.length) throw new Error(`workspace ${ws} is not seeded (run seed:large)`);
  return rows.map((r) => r.id);
}

/** A filter that matches exactly `size` rows: one source stage, cut by created_at. */
export async function exactFilter(ws: string, sourceStage: number, size: number) {
  const { rows } = await db.query<{ created_at: Date }>(
    'SELECT created_at FROM opportunities WHERE workspace_id = $1 AND stage_id = $2 ORDER BY created_at DESC OFFSET $3 LIMIT 1',
    [ws, sourceStage, size - 1],
  );
  if (!rows[0]) throw new Error(`stage ${sourceStage} has fewer than ${size} rows`);
  return { stageId: sourceStage, createdFrom: rows[0].created_at.toISOString() };
}

export async function submit(ws: string, body: unknown): Promise<{ ms: number; job: { jobId: string; total: number } }> {
  const started = performance.now();
  const res = await fetch(`${API}/bulk-moves`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-workspace-id': ws, 'idempotency-key': `bench-${Date.now()}-${Math.random()}` },
    body: JSON.stringify(body),
  });
  const ms = performance.now() - started;
  if (res.status !== 202) throw new Error(`submit failed: ${res.status} ${await res.text()}`);
  return { ms, job: await res.json() };
}

export type JobRow = { status: string; total: number; moved: number; skipped: number; created_at: Date; started_at: Date; finished_at: Date };

export async function jobRow(jobId: string): Promise<JobRow> {
  return (await db.query<JobRow>('SELECT status, total, moved, skipped, created_at, started_at, finished_at FROM bulk_jobs WHERE id = $1', [jobId])).rows[0];
}

export async function waitTerminal(jobId: string, everyMs = 100): Promise<JobRow> {
  for (;;) {
    const j = await jobRow(jobId);
    if (j.status === 'completed' || j.status === 'failed') return j;
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** Puts moved rows back in their source stage so the benchmark can be rerun on the same data. */
export async function restore(jobId: string): Promise<void> {
  await db.query(
    `UPDATE opportunities o SET stage_id = t.from_stage_id, version = o.version + 1, updated_at = now()
     FROM stage_transitions t WHERE t.bulk_job_id = $1 AND o.id = t.opportunity_id`,
    [jobId],
  );
}

export function percentiles(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const at = (p: number) => (s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : NaN);
  const r = (v: number) => Math.round(v * 10) / 10;
  return { n: s.length, p50: r(at(50)), p95: r(at(95)), p99: r(at(99)), max: r(at(100)) };
}

export const seconds = (from: Date, to: Date) => (to.getTime() - from.getTime()) / 1000;
