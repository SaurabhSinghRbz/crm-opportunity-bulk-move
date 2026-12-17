// Bulk move of exactly 50,000 opportunities in the large workspace. Needs the API and a worker running.
import { LARGE_WS } from '../scripts/seed.js';
import { verifyJob } from '../scripts/verify-job.js';
import { db, exactFilter, restore, seconds, stageIds, submit, waitTerminal } from './lib.js';

const SIZE = Number(process.env.BULK_SIZE ?? 50_000);
const runs = Number(process.argv[2] ?? 3);
const stages = await stageIds(LARGE_WS);

for (let run = 1; run <= runs; run++) {
  const filter = await exactFilter(LARGE_WS, stages[0], SIZE);
  const { ms, job } = await submit(LARGE_WS, { targetStageId: stages[11], filter });
  const done = await waitTerminal(job.jobId);
  const wall = seconds(done.created_at, done.finished_at);
  const processing = seconds(done.started_at, done.finished_at);
  const invariants = Object.values(await verifyJob(db, job.jobId)).every(Boolean);
  console.log(
    JSON.stringify({
      run,
      status: done.status,
      total: done.total,
      moved: done.moved,
      skipped: done.skipped,
      submitMs: Math.round(ms),
      wallClockS: wall,
      processingS: processing,
      rowsPerSec: Math.round(done.total / wall),
      invariants,
    }),
  );
  await restore(job.jobId);
}
await db.end();
