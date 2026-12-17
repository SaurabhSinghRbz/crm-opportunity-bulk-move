// SIGKILL the worker at ~30k of a 50k move, restart it, and time the resume. Needs the API running and NO other worker.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { LARGE_WS } from '../scripts/seed.js';
import { verifyJob } from '../scripts/verify-job.js';
import { db, exactFilter, jobRow, restore, stageIds, submit, waitTerminal } from './lib.js';

const KILL_AT = Number(process.env.KILL_AT ?? 30_000);
const startWorker = () => spawn(process.execPath, ['dist/src/worker.js'], { stdio: 'inherit', env: process.env });

const stages = await stageIds(LARGE_WS);
const filter = await exactFilter(LARGE_WS, stages[0], 50_000);
const { job } = await submit(LARGE_WS, { targetStageId: stages[11], filter });

const first = startWorker();
let row = await jobRow(job.jobId);
while (row.moved + row.skipped < KILL_AT) {
  await new Promise((r) => setTimeout(r, 20));
  row = await jobRow(job.jobId);
}
first.kill('SIGKILL');
await once(first, 'exit');
const atKill = await jobRow(job.jobId);
const inTarget = (await db.query('SELECT count(*)::int AS n FROM stage_transitions WHERE bulk_job_id = $1', [job.jobId])).rows[0].n;

const restartedAt = Date.now();
const second = startWorker();
const done = await waitTerminal(job.jobId, 20);
const resumeS = (Date.now() - restartedAt) / 1000;
second.kill('SIGTERM');
await once(second, 'exit');

console.log(
  JSON.stringify({
    committedAtKill: atKill.moved + atKill.skipped,
    transitionsAtKill: inTarget,
    status: done.status,
    total: done.total,
    moved: done.moved,
    skipped: done.skipped,
    resumeToCompletionS: resumeS,
    invariants: await verifyJob(db, job.jobId),
  }),
);
await restore(job.jobId);
await db.end();
