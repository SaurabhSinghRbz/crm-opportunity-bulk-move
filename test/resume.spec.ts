import { once } from 'node:events';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Api, db, expectInvariants, job, kill, killAll, progress, startApi, startWorker, submit, waitFor, waitForStatus, workspace } from './helpers.js';

const inTarget = async (ws: string, stage: number) =>
  (await db.query('SELECT count(*)::int AS n FROM opportunities WHERE workspace_id = $1 AND stage_id = $2', [ws, stage])).rows[0].n;

describe('resume after a crash', () => {
  let api: Api;
  beforeAll(async () => (api = await startApi({ STALL_AFTER_S: 1 })));
  afterEach(killAll);
  afterAll(() => kill(api.proc));

  it('T5 + T10: SIGKILL between the chunk and COMMIT loses only that chunk; a new worker finishes correctly', async () => {
    const { ws, stages } = await workspace(12_000);
    const target = stages[0];
    const before = await inTarget(ws, target);
    const { body } = await submit(api, ws, 'kill-me', { targetStageId: target });
    expect(body.total).toBeGreaterThan(5_000);

    // Dies after its 6th chunk statement, before that COMMIT: exactly 5 chunks are durable.
    const doomed = await startWorker({ CHUNK_SIZE: 500, WORKER_CONCURRENCY: 1, FAULT_KILL_AFTER_CHUNKS: 6 });
    if (doomed.exitCode === null && doomed.signalCode === null) await once(doomed, 'exit');

    const crashed = await job(body.jobId);
    expect(crashed.moved + crashed.skipped).toBe(2_500);
    expect(crashed.status).toBe('running');
    expect(await inTarget(ws, target)).toBe(before + 2_500);

    // T10: with no worker alive the job is reported as stalled, from committed state only.
    const stalled = await waitFor(() => progress(api, ws, body.jobId), (p) => p.health === 'stalled', 10_000);
    expect(stalled.moved + stalled.skipped).toBe(2_500);
    expect(stalled.percent).toBeLessThan(100);

    await startWorker({ CHUNK_SIZE: 500 });
    const done = await waitForStatus(api, ws, body.jobId, 'completed');
    expect(done.moved).toBe(body.total);
    expect(done.percent).toBe(100);
    expect(await inTarget(ws, target)).toBe(before + body.total);
    await expectInvariants(body.jobId);
  });

  it('T7: two worker processes on one job never double-apply a chunk', async () => {
    const { ws, stages } = await workspace(10_000);
    const { body } = await submit(api, ws, 'two-workers', { targetStageId: stages[0] });

    await Promise.all([startWorker({ CHUNK_SIZE: 200, WORKER_CONCURRENCY: 4 }), startWorker({ CHUNK_SIZE: 200, WORKER_CONCURRENCY: 4 })]);
    const done = await waitForStatus(api, ws, body.jobId, 'completed');

    expect(done.moved).toBe(body.total);
    expect(done.skipped).toBe(0);
    await expectInvariants(body.jobId);
  });
});
