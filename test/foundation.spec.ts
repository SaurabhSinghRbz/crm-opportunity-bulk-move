import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Api, call, db, kill, startApi, workspace } from './helpers.js';

describe('foundation endpoints', () => {
  let api: Api;
  beforeAll(async () => (api = await startApi()));
  afterAll(() => kill(api.proc));

  it('T11a: create, move with history, optimistic If-Match, same-stage no-op', async () => {
    const { ws, stages } = await workspace(0);
    const other = await workspace(0);
    const created = await call(api, 'POST', '/opportunities', ws, { stageId: stages[0], name: 'Acme', valueCents: 125_000, ownerId: randomUUID() });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ stage: { id: stages[0], name: 'New Lead' }, version: 1, status: 'open' });

    const foreign = await call(api, 'POST', '/opportunities', ws, { stageId: other.stages[0], name: 'X', valueCents: 1, ownerId: randomUUID() });
    expect(foreign.status).toBe(422);

    const id = created.body.id;
    const moved = await call(api, 'PATCH', `/opportunities/${id}/stage`, ws, { stageId: stages[3] }, { 'if-match': '1' });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({
      stage: { id: stages[3] }, version: 2,
      transition: { from: { id: stages[0], name: 'New Lead' }, to: { id: stages[3] } },
    });

    const stale = await call(api, 'PATCH', `/opportunities/${id}/stage`, ws, { stageId: stages[4] }, { 'if-match': '1' });
    expect(stale.status).toBe(409);
    const noop = await call(api, 'PATCH', `/opportunities/${id}/stage`, ws, { stageId: stages[3] });
    expect(noop.status).toBe(200);
    expect(noop.body).toMatchObject({ version: 2, transition: null });

    const history = await db.query('SELECT from_stage_id, to_stage_id, bulk_job_id FROM stage_transitions WHERE opportunity_id = $1', [id]);
    expect(history.rows).toEqual([{ from_stage_id: stages[0], to_stage_id: stages[3], bulk_job_id: null }]);

    expect((await call(api, 'PATCH', `/opportunities/${id}/stage`, other.ws, { stageId: other.stages[1] })).status).toBe(404);
  });

  it('T11c: GET /stages returns only this workspace\'s pipeline, in order, with outcomes', async () => {
    const { ws, stages } = await workspace(0);
    const other = await workspace(0);
    const res = await call(api, 'GET', '/stages', ws);
    expect(res.status).toBe(200);
    const items: { id: number; name: string; position: number; outcome: string }[] = res.body.items;
    expect(items.map((s) => s.id)).toEqual(stages);
    expect(items.map((s) => s.position)).toEqual(stages.map((_, i) => i + 1));
    expect(items.find((s) => s.name === 'Closed Won')?.outcome).toBe('won');
    expect(items.find((s) => s.name === 'Closed Lost')?.outcome).toBe('lost');
    expect(items.some((s) => other.stages.includes(s.id))).toBe(false);
    expect((await call(api, 'GET', '/stages', randomUUID())).body.items).toEqual([]);
  });

  it('T11b: keyset pagination returns every row once, newest first, and stays inside the workspace', async () => {
    const { ws, stages } = await workspace(0);
    await db.query(
      `INSERT INTO opportunities (workspace_id, stage_id, name, value_cents, owner_id)
       SELECT $1, $2, 'Deal ' || g, g, gen_random_uuid() FROM generate_series(1, 120) g`,
      [ws, stages[2]],
    );
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: { body: { items: { id: number }[]; nextCursor: string | null } } = await call(
        api, 'GET', `/stages/${stages[2]}/opportunities?limit=40${cursor ? `&cursor=${cursor}` : ''}`, ws,
      );
      seen.push(...page.body.items.map((o) => o.id));
      cursor = page.body.nextCursor;
      pages++;
    } while (cursor);
    // 120 rows / 40 = exactly 3 pages: limit + 1 means no trailing empty page.
    expect(pages).toBe(3);
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
    expect(seen).toEqual([...seen].sort((x, y) => y - x));

    const intruder = await workspace(0);
    expect((await call(api, 'GET', `/stages/${stages[2]}/opportunities`, intruder.ws)).body.items).toEqual([]);
    expect((await call(api, 'GET', `/stages/${stages[2]}/opportunities`, 'not-a-uuid')).status).toBe(400);
    expect((await call(api, 'GET', `/stages/${stages[2]}/opportunities?cursor=123`, ws)).status).toBe(400);
  });
});
