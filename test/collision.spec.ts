import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Api, call, db, expectInvariants, kill, killAll, progress, startApi, startWorker, submit, waitFor, waitForStatus, workspace } from './helpers.js';

/** Snapshot ids not already in `manualStage`, so a manual move to it is a real edit, not a no-op. */
const snapshotIds = async (jobId: string, manualStage: number): Promise<number[]> =>
  (
    await db.query(
      `SELECT i.opportunity_id FROM bulk_job_items i JOIN opportunities o ON o.id = i.opportunity_id
       WHERE i.job_id = $1 AND o.stage_id <> $2 ORDER BY i.opportunity_id`,
      [jobId, manualStage],
    )
  ).rows.map((r) => r.opportunity_id);

const stageOf = async (ids: number[]): Promise<Map<number, number>> =>
  new Map((await db.query('SELECT id, stage_id FROM opportunities WHERE id = ANY($1)', [ids])).rows.map((r) => [r.id, r.stage_id]));

const jobTransitions = async (jobId: string, ids: number[]): Promise<number> =>
  (await db.query('SELECT count(*)::int AS n FROM stage_transitions WHERE bulk_job_id = $1 AND opportunity_id = ANY($2)', [jobId, ids]))
    .rows[0].n;

describe('concurrent manual edits', () => {
  let api: Api;
  beforeAll(async () => (api = await startApi()));
  afterEach(killAll);
  afterAll(() => kill(api.proc));

  it('T6a: records edited after submission are skipped, never overwritten', async () => {
    const { ws, stages } = await workspace(3_000);
    const target = stages[0];
    const { body } = await submit(api, ws, 'collide', { targetStageId: target });
    const ids = await snapshotIds(body.jobId, stages[11]);
    const movedByHand = ids.filter((_, i) => i % 40 === 0);
    const renamed = ids.filter((_, i) => i % 40 === 1);

    for (const id of movedByHand) {
      expect((await call(api, 'PATCH', `/opportunities/${id}/stage`, ws, { stageId: stages[11] })).status).toBe(200);
    }
    // A non-stage edit (no endpoint exists for it) also bumps the version.
    await db.query(`UPDATE opportunities SET name = name || ' (renamed)', version = version + 1 WHERE id = ANY($1)`, [renamed]);

    await startWorker();
    const done = await waitForStatus(api, ws, body.jobId, 'completed');

    expect(done.skipped).toBe(movedByHand.length + renamed.length);
    expect(done.moved).toBe(body.total - done.skipped);
    expect([...(await stageOf(movedByHand)).values()].every((s) => s === stages[11])).toBe(true);
    expect(await jobTransitions(body.jobId, [...movedByHand, ...renamed])).toBe(0);
    await expectInvariants(body.jobId);
  });

  it('T6b: manual moves racing a running job always keep the human edit as the final state', async () => {
    const { ws, stages } = await workspace(6_000);
    const target = stages[0];
    const manualStage = stages[11];
    const { body } = await submit(api, ws, 'race', { targetStageId: target });
    const ids = await snapshotIds(body.jobId, manualStage);
    const raced = ids.filter((_, i) => i % 25 === 0);

    // Paced to roughly 2 s so the manual moves interleave with the job in both orders.
    await startWorker({ CHUNK_SIZE: 100, WS_ROWS_PER_SEC: 2_500 });
    await waitFor(() => progress(api, ws, body.jobId), (p) => p.moved > 0);
    for (const id of raced) {
      expect((await call(api, 'PATCH', `/opportunities/${id}/stage`, ws, { stageId: manualStage })).status).toBe(200);
    }
    const done = await waitForStatus(api, ws, body.jobId, 'completed');

    const finalStages = await stageOf(raced);
    expect([...finalStages.values()].every((s) => s === manualStage)).toBe(true);
    // Rows the job reached first were moved then re-moved by hand; the rest were skipped.
    expect(done.skipped).toBeGreaterThan(0);
    expect(done.skipped).toBeLessThan(raced.length);
    await expectInvariants(body.jobId);
  });
});
