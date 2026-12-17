import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Api, db, kill, killAll, startApi, submit, workspace } from './helpers.js';

describe('idempotent submission', () => {
  let api: Api;
  beforeAll(async () => (api = await startApi({ MAX_BULK: 1_000 })));
  afterEach(killAll);
  afterAll(() => kill(api.proc));

  it('T1: 20 concurrent identical submits create exactly one job and never return 409', async () => {
    const { ws, stages } = await workspace(800);
    const body = { targetStageId: stages[1], filter: { stageId: stages[0] } };

    const responses = await Promise.all(Array.from({ length: 20 }, () => submit(api, ws, 'same-key', body)));

    expect(responses.map((r) => r.status)).toEqual(Array(20).fill(202));
    expect(new Set(responses.map((r) => r.body.jobId)).size).toBe(1);
    expect(responses.filter((r) => r.headers.get('idempotent-replayed') === 'true')).toHaveLength(19);
    const jobs = await db.query('SELECT id, total FROM bulk_jobs WHERE workspace_id = $1', [ws]);
    expect(jobs.rowCount).toBe(1);
    const items = await db.query('SELECT count(*)::int AS n FROM bulk_job_items WHERE job_id = $1', [jobs.rows[0].id]);
    expect(items.rows[0].n).toBe(jobs.rows[0].total);
  });

  it('T2: key reuse with a different body is 422; keys are scoped per workspace; a new key is a new job', async () => {
    const a = await workspace(200);
    const b = await workspace(200);
    const body = { targetStageId: a.stages[1], filter: { stageId: a.stages[0] } };

    const first = await submit(api, a.ws, 'k1', body);
    const changed = await submit(api, a.ws, 'k1', { ...body, targetStageId: a.stages[2] });
    const reordered = await submit(api, a.ws, 'k1', { filter: { stageId: a.stages[0] }, targetStageId: a.stages[1] });
    const otherWs = await submit(api, b.ws, 'k1', { targetStageId: b.stages[1], filter: { stageId: b.stages[0] } });
    const newKey = await submit(api, a.ws, 'k2', body);

    expect(first.status).toBe(202);
    expect(changed.status).toBe(422);
    expect(reordered.status).toBe(202);
    expect(reordered.body.jobId).toBe(first.body.jobId);
    expect(otherWs.status).toBe(202);
    expect(otherWs.body.jobId).not.toBe(first.body.jobId);
    expect(newKey.status).toBe(202);
    expect(newKey.body.jobId).not.toBe(first.body.jobId);
  });

  it('T3: a replay after an API restart returns the same job (dedupe state lives in Postgres)', async () => {
    const { ws, stages } = await workspace(200);
    const body = { targetStageId: stages[1], filter: { stageId: stages[0] } };
    const before = await submit(api, ws, 'restart-key', body);

    await kill(api.proc);
    api = await startApi({ MAX_BULK: 1_000 });
    const after = await submit(api, ws, 'restart-key', body);

    expect(after.status).toBe(202);
    expect(after.body.jobId).toBe(before.body.jobId);
    expect(after.headers.get('idempotent-replayed')).toBe('true');
  });

  it('T4: a filter over the limit is rejected and leaves no job or snapshot behind', async () => {
    const { ws, stages } = await workspace(3_000);
    const res = await submit(api, ws, 'too-big', { targetStageId: stages[11] });

    expect(res.status).toBe(422);
    const left = await db.query(
      `SELECT (SELECT count(*) FROM bulk_jobs WHERE workspace_id = $1)::int AS jobs,
              (SELECT count(*) FROM bulk_job_items i JOIN opportunities o ON o.id = i.opportunity_id
               WHERE o.workspace_id = $1)::int AS items`,
      [ws],
    );
    expect(left.rows[0]).toEqual({ jobs: 0, items: 0 });
    // The key was not burned: a narrower request under the same key succeeds.
    const narrowed = await submit(api, ws, 'too-big', { targetStageId: stages[11], filter: { stageId: stages[5] } });
    expect(narrowed.status).toBe(202);
  });

  it('rejects a missing Idempotency-Key and a target stage from another workspace', async () => {
    const a = await workspace(50);
    const b = await workspace(50);
    const noKey = await submit(api, a.ws, '', { targetStageId: a.stages[1] });
    const foreign = await submit(api, a.ws, 'foreign', { targetStageId: b.stages[1] });
    expect(noKey.status).toBe(400);
    expect(foreign.status).toBe(422);
  });
});
