import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type pg from 'pg';
import { PG } from '../db/db.module.js';
import { type CreateOpportunity, encodeCursor } from './schemas.js';
import { statusIn } from './status.sql.js';

// Response shape; every query aliases the opportunity as o and its current stage as s.
const COLS = `o.id, o.name, o.value_cents AS "valueCents", o.status, json_build_object('id', s.id, 'name', s.name) AS stage,
  o.owner_id AS "ownerId", o.version, o.created_at AS "createdAt", o.updated_at AS "updatedAt"`;

const INSERT = `
  WITH o AS (
    INSERT INTO opportunities (workspace_id, stage_id, name, value_cents, status, owner_id)
    VALUES ($1, $2, $3, $4, ${statusIn('$2', '$1', `coalesce($5::opp_status, 'open')`)}, $6)
    RETURNING *
  )
  SELECT ${COLS} FROM o JOIN stages s ON s.id = o.stage_id`;

// One round-trip: conditional move + status from the target stage + history row. OLD.* (PG18) avoids a read.
const MOVE = `
  WITH m AS (
    UPDATE opportunities SET stage_id = $3, status = ${statusIn('$3', '$2', 'status')}, version = version + 1, updated_at = now()
    WHERE id = $1 AND workspace_id = $2 AND stage_id <> $3 AND ($4::int IS NULL OR version = $4)
    RETURNING *, OLD.stage_id AS from_stage_id
  ), t AS (
    INSERT INTO stage_transitions (workspace_id, opportunity_id, from_stage_id, to_stage_id)
    SELECT $2, id, from_stage_id, stage_id FROM m
  )
  SELECT ${COLS}, json_build_object('from', json_build_object('id', f.id, 'name', f.name),
                                    'to', json_build_object('id', s.id, 'name', s.name)) AS transition
  FROM m o JOIN stages s ON s.id = o.stage_id JOIN stages f ON f.id = o.from_stage_id`;

const GET = `SELECT ${COLS}, null AS transition FROM opportunities o JOIN stages s ON s.id = o.stage_id WHERE o.id = $1 AND o.workspace_id = $2`;

// limit + 1 rows tell us whether another page exists without a count.
const LIST = `
  SELECT ${COLS} FROM opportunities o JOIN stages s ON s.id = o.stage_id
  WHERE o.workspace_id = $1 AND o.stage_id = $2 AND ($3::bigint IS NULL OR o.id < $3)
  ORDER BY o.id DESC
  LIMIT $4 + 1`;

const STAGES = `SELECT id, name, position, outcome FROM stages WHERE workspace_id = $1 ORDER BY position`;

type Opportunity = { id: number; version: number } & Record<string, unknown>;

@Injectable()
export class OpportunitiesService {
  constructor(@Inject(PG) private readonly db: pg.Pool) {}

  async create(ws: string, o: CreateOpportunity): Promise<Opportunity> {
    const { rows } = await this.db.query<Opportunity>(INSERT, [ws, o.stageId, o.name, o.valueCents, o.status, o.ownerId]);
    return rows[0];
  }

  async move(ws: string, id: number, stageId: number, expectedVersion: number | null): Promise<Opportunity> {
    const moved = await this.db.query<Opportunity>(MOVE, [id, ws, stageId, expectedVersion]);
    if (moved.rows[0]) return moved.rows[0];

    // Failure path only: work out why nothing was updated.
    const { rows } = await this.db.query<Opportunity>(GET, [id, ws]);
    const current = rows[0];
    if (!current) throw new NotFoundException('opportunity not found');
    if (expectedVersion !== null && current.version !== expectedVersion) {
      throw new ConflictException({ message: 'stale version', currentVersion: current.version });
    }
    return current;
  }

  async list(ws: string, stageId: number, cursor: number | undefined, limit: number) {
    const { rows } = await this.db.query<Opportunity>(LIST, [ws, stageId, cursor ?? null, limit]);
    const items = rows.slice(0, limit);
    return { items, nextCursor: rows.length > limit ? encodeCursor(items[items.length - 1].id) : null };
  }

  async stages(ws: string) {
    return { items: (await this.db.query(STAGES, [ws])).rows };
  }
}
