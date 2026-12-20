import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type pg from 'pg';
import { PG } from '../db/db.module.js';
import type { CreateOpportunity } from './schemas.js';
import { statusIn } from './status.sql.js';

const COLS = `id, stage_id AS "stageId", name, value_cents AS "valueCents", status, owner_id AS "ownerId",
  version, created_at AS "createdAt", updated_at AS "updatedAt"`;

const INSERT = `
  INSERT INTO opportunities (workspace_id, stage_id, name, value_cents, status, owner_id)
  VALUES ($1, $2, $3, $4, ${statusIn('$2', '$1', `coalesce($5::opp_status, 'open')`)}, $6)
  RETURNING ${COLS}`;

// One round-trip: conditional move + status from the target stage + history row. OLD.* (PG18) avoids a read.
const MOVE = `
  WITH m AS (
    UPDATE opportunities SET stage_id = $3, status = ${statusIn('$3', '$2', 'status')}, version = version + 1, updated_at = now()
    WHERE id = $1 AND workspace_id = $2 AND stage_id <> $3 AND ($4::int IS NULL OR version = $4)
    RETURNING ${COLS}, OLD.stage_id AS "fromStageId"
  ), t AS (
    INSERT INTO stage_transitions (workspace_id, opportunity_id, from_stage_id, to_stage_id)
    SELECT $2, id, "fromStageId", "stageId" FROM m
  )
  SELECT * FROM m`;

const GET = `SELECT ${COLS} FROM opportunities WHERE id = $1 AND workspace_id = $2`;

const LIST = `
  SELECT ${COLS} FROM opportunities
  WHERE workspace_id = $1 AND stage_id = $2 AND ($3::bigint IS NULL OR id < $3)
  ORDER BY id DESC
  LIMIT $4`;

const STAGES = `SELECT id, name, position, outcome FROM stages WHERE workspace_id = $1 ORDER BY position`;

type Opportunity = { id: number; stageId: number; version: number } & Record<string, unknown>;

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
    return { items: rows, nextCursor: rows.length === limit ? rows[rows.length - 1].id : null };
  }

  async stages(ws: string) {
    return { items: (await this.db.query(STAGES, [ws])).rows };
  }
}
