import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Api, expectInvariants, job, kill, killAll, progress, startApi, startWorker, submit, waitFor, waitForStatus, workspace } from './helpers.js';

describe('tenant isolation and fairness', () => {
  let api: Api;
  beforeAll(async () => (api = await startApi()));
  afterEach(killAll);
  afterAll(() => kill(api.proc));

  it('T8a: a small workspace finishes while a big job in another workspace is still running', async () => {
    const big = await workspace(40_000);
    const small = await workspace(1_000);
    const a = (await submit(api, big.ws, 'big', { targetStageId: big.stages[0] })).body;

    // One loop and no pacing: only the claim order decides who goes next. FIFO would starve the small job.
    await startWorker({ WORKER_CONCURRENCY: 1, CHUNK_SIZE: 500 });
    await waitFor(() => progress(api, big.ws, a.jobId), (p) => p.moved > 0);
    const b = (await submit(api, small.ws, 'small', { targetStageId: small.stages[0] })).body;

    await waitForStatus(api, small.ws, b.jobId, 'completed');
    await waitForStatus(api, big.ws, a.jobId, 'completed');
    const [bigJob, smallJob] = [await job(a.jobId), await job(b.jobId)];
    expect(smallJob.finished_at.getTime()).toBeLessThan(bigJob.finished_at.getTime());
    await expectInvariants(a.jobId);
    await expectInvariants(b.jobId);
  });

  it('T8b: a workspace never runs two bulk jobs at once, even with idle worker capacity', async () => {
    const { ws, stages } = await workspace(20_000);
    const first = (await submit(api, ws, 'first', { targetStageId: stages[0] })).body;
    const second = (await submit(api, ws, 'second', { targetStageId: stages[1], filter: { stageId: stages[2] } })).body;

    // Paced so the first job is observably running (~4 s); the started/finished check below holds at any speed.
    await startWorker({ WORKER_CONCURRENCY: 4, CHUNK_SIZE: 500, WS_ROWS_PER_SEC: 5000 });
    const waiting = await waitFor(() => progress(api, ws, second.jobId), (p) => p.waitingForWorkspaceSlot || p.status === 'completed');
    expect(waiting.status).toBe('queued');

    await waitForStatus(api, ws, second.jobId, 'completed');
    const [j1, j2] = [await job(first.jobId), await job(second.jobId)];
    expect(j2.started_at.getTime()).toBeGreaterThanOrEqual(j1.finished_at.getTime());
    await expectInvariants(first.jobId);
    await expectInvariants(second.jobId);
  });
});
