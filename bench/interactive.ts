// Constant-arrival-rate load on interactive endpoints, in the large workspace and in a small one.
// `node bench/interactive.js` measures a baseline; add `--with-bulk` to run a 50k bulk move at the same time.
import { LARGE_WS, SMALL_WS } from '../scripts/seed.js';
import { API, db, exactFilter, percentiles, restore, stageIds, submit, waitTerminal } from './lib.js';

const RATE = Number(process.env.RPS ?? 50);
const DURATION_S = Number(process.env.DURATION_S ?? 20);
const withBulk = process.argv.includes('--with-bulk');

type Target = { name: string; ws: string; stages: number[]; ids: number[]; samples: number[]; errors: number };

async function target(name: string, ws: string): Promise<Target> {
  const ids = (await db.query<{ id: number }>('SELECT id FROM opportunities WHERE workspace_id = $1 ORDER BY random() LIMIT 2000', [ws])).rows;
  return { name, ws, stages: await stageIds(ws), ids: ids.map((r) => r.id), samples: [], errors: 0 };
}

const pick = <T>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];

/** 80% list a stage page, 20% move one opportunity by hand. */
async function request(t: Target): Promise<void> {
  const move = Math.random() < 0.2;
  const started = performance.now();
  const res = move
    ? await fetch(`${API}/opportunities/${pick(t.ids)}/stage`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-workspace-id': t.ws },
        body: JSON.stringify({ stageId: pick(t.stages) }),
      })
    : await fetch(`${API}/stages/${pick(t.stages)}/opportunities?limit=50`, { headers: { 'x-workspace-id': t.ws } });
  await res.arrayBuffer();
  t.samples.push(performance.now() - started);
  if (res.status >= 400) t.errors++;
}

/** Fires requests on a fixed schedule regardless of response time, so slow responses cannot hide queueing. */
async function load(t: Target, until: () => boolean): Promise<void> {
  const inflight: Promise<void>[] = [];
  const interval = 1000 / RATE;
  let next = performance.now();
  while (!until()) {
    inflight.push(request(t).catch(() => void t.errors++));
    next += interval;
    await new Promise((r) => setTimeout(r, Math.max(0, next - performance.now())));
  }
  await Promise.all(inflight);
}

const big = await target('same workspace (500k)', LARGE_WS);
const small = await target('other workspace (small)', SMALL_WS[0][0]);

let bulkDone = false;
let bulkInfo: unknown = null;
const deadline = Date.now() + DURATION_S * 1000;
const stop = () => (withBulk ? bulkDone : Date.now() > deadline);

const bulk = withBulk
  ? (async () => {
      const filter = await exactFilter(LARGE_WS, big.stages[0], 50_000);
      const { job } = await submit(LARGE_WS, { targetStageId: big.stages[11], filter });
      const done = await waitTerminal(job.jobId);
      bulkDone = true;
      bulkInfo = { status: done.status, total: done.total, moved: done.moved, skipped: done.skipped };
      await restore(job.jobId);
    })()
  : Promise.resolve();

await Promise.all([load(big, stop), load(small, stop), bulk]);
console.log(JSON.stringify({ mode: withBulk ? 'during 50k bulk move' : 'baseline', rps: RATE, bulk: bulkInfo }));
for (const t of [big, small]) console.log(JSON.stringify({ target: t.name, errors: t.errors, ...percentiles(t.samples) }));
await db.end();
