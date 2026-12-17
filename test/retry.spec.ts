import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Api, db, expectInvariants, kill, killAll, progress, startApi, startWorker, submit, waitFor, waitForStatus, workspace } from './helpers.js';

describe('retry and failure', () => {
  let api: Api;
  beforeAll(async () => (api = await startApi()));
  afterEach(killAll);
  afterAll(() => kill(api.proc));

  it('T9a: a row held by another transaction past lock_timeout makes the job retry, then complete', async () => {
    const { ws, stages } = await workspace(1_000);
    const { body } = await submit(api, ws, 'locked', { targetStageId: stages[0] });
    const blocker = await db.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        'SELECT 1 FROM opportunities WHERE id = (SELECT min(opportunity_id) FROM bulk_job_items WHERE job_id = $1) FOR UPDATE',
        [body.jobId],
      );
      await startWorker({ BACKOFF_BASE_S: 0.2 });
      const retrying = await waitFor(() => progress(api, ws, body.jobId), (p) => p.attempts > 0);
      expect(retrying.lastError).toContain('55P03');
      expect(retrying.health).toBe('retrying');
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    const done = await waitForStatus(api, ws, body.jobId, 'completed');
    expect(done.attempts).toBe(0);
    expect(done.lastError).toBeNull();
    await expectInvariants(body.jobId);
  });

  it('T9b: transient failures back off and recover', async () => {
    const { ws, stages } = await workspace(1_000);
    const { body } = await submit(api, ws, 'flaky', { targetStageId: stages[0] });
    await startWorker({ FAULT_ERROR: '40001', FAULT_ERROR_TIMES: 2, BACKOFF_BASE_S: 0.05 });
    const done = await waitForStatus(api, ws, body.jobId, 'completed');
    expect(done.moved).toBe(body.total);
    await expectInvariants(body.jobId);
  });

  it('T9c: a permanent error fails the job on the first attempt', async () => {
    const { ws, stages } = await workspace(500);
    const { body } = await submit(api, ws, 'broken', { targetStageId: stages[0] });
    await startWorker({ FAULT_ERROR: 'P0001' });
    const failed = await waitForStatus(api, ws, body.jobId, 'failed');
    expect(failed.attempts).toBe(1);
    expect(failed.lastError).toContain('injected fault');
    expect(failed.moved).toBe(0);
  });

  it('T9d: endless transient failures stop at MAX_ATTEMPTS and free the workspace slot', async () => {
    const { ws, stages } = await workspace(500);
    const { body } = await submit(api, ws, 'never', { targetStageId: stages[0] });
    const flaky = await startWorker({ FAULT_ERROR: '40001', MAX_ATTEMPTS: 3, BACKOFF_BASE_S: 0.05 });
    const failed = await waitForStatus(api, ws, body.jobId, 'failed');
    expect(failed.attempts).toBe(3);
    expect(failed.health).toBe('failed');

    await kill(flaky);
    await startWorker();
    const next = (await submit(api, ws, 'after-failure', { targetStageId: stages[1], filter: { stageId: stages[2] } })).body;
    await waitForStatus(api, ws, next.jobId, 'completed');
  });
});
