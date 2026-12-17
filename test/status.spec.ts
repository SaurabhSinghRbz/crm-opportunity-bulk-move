import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Api, call, db, expectInvariants, kill, killAll, startApi, startWorker, submit, waitForStatus, workspace } from './helpers.js';

// Seeded pipeline positions (0-based): 8 = Closed Won, 9 = Closed Lost.
const WON = 8;
const LOST = 9;

describe('status follows stage', () => {
  let api: Api;
  beforeAll(async () => (api = await startApi()));
  afterEach(killAll);
  afterAll(() => kill(api.proc));

  it('T12a: create and manual moves derive status from the stage; abandoned survives open-stage moves', async () => {
    const { ws, stages } = await workspace(0);
    const make = (stageId: number, status?: string) =>
      call(api, 'POST', '/opportunities', ws, { stageId, name: 'Deal', valueCents: 1, ownerId: randomUUID(), status });
    const move = (id: number, stageId: number) => call(api, 'PATCH', `/opportunities/${id}/stage`, ws, { stageId });

    expect((await make(stages[WON])).body.status).toBe('won');
    expect((await make(stages[LOST])).body.status).toBe('lost');
    expect((await make(stages[0], 'won')).status).toBe(400); // won/lost only come from a closed stage

    const deal = (await make(stages[0], 'abandoned')).body;
    expect(deal.status).toBe('abandoned');
    expect((await move(deal.id, stages[1])).body.status).toBe('abandoned');
    expect((await move(deal.id, stages[WON])).body.status).toBe('won');
    expect((await move(deal.id, stages[LOST])).body.status).toBe('lost');
    expect((await move(deal.id, stages[2])).body.status).toBe('open'); // leaving a closed stage reopens it
  });

  it('T12b: the database rejects a status that does not match the stage, whatever the write path', async () => {
    const { ws, stages } = await workspace(0);
    const insert = (stageId: number, status: string) =>
      db.query(`INSERT INTO opportunities (workspace_id, stage_id, name, value_cents, status, owner_id)
                VALUES ($1, $2, 'x', 1, $3, gen_random_uuid())`, [ws, stageId, status]);

    await expect(insert(stages[WON], 'open')).rejects.toMatchObject({ code: '23503' });
    await expect(insert(stages[0], 'lost')).rejects.toMatchObject({ code: '23503' });
    await insert(stages[0], 'open');
    await expect(db.query(`UPDATE opportunities SET status = 'won' WHERE workspace_id = $1`, [ws])).rejects.toMatchObject({ code: '23503' });
  });

  it('T12c: a bulk move into Closed Won wins every moved deal, and a bulk move out reopens them', async () => {
    const { ws, stages } = await workspace(1_500);
    await startWorker({ CHUNK_SIZE: 200 });

    const into = (await submit(api, ws, 'into-won', { targetStageId: stages[WON] })).body;
    await waitForStatus(api, ws, into.jobId, 'completed');
    await expectInvariants(into.jobId);
    const won = await db.query(`SELECT status, count(*)::int AS n FROM opportunities WHERE workspace_id = $1 GROUP BY 1`, [ws]);
    expect(won.rows).toEqual([{ status: 'won', n: 1_500 }]);

    const out = (await submit(api, ws, 'out', { targetStageId: stages[3], filter: { stageId: stages[WON] } })).body;
    await waitForStatus(api, ws, out.jobId, 'completed');
    await expectInvariants(out.jobId);
    const open = await db.query(`SELECT status, count(*)::int AS n FROM opportunities WHERE workspace_id = $1 GROUP BY 1`, [ws]);
    expect(open.rows).toEqual([{ status: 'open', n: 1_500 }]);
  });
});
