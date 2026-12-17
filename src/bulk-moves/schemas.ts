import { createHash } from 'node:crypto';
import { z } from 'zod';
import { uuid } from '../common/http.js';
import { STATUSES, stageId } from '../opportunities/schemas.js';

const cents = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const instant = z
  .string()
  .refine((s) => !Number.isNaN(Date.parse(s)), 'must be an ISO-8601 timestamp')
  .transform((s) => new Date(s).toISOString());

const filterSchema = z
  .object({
    stageId: stageId.optional(),
    ownerId: uuid.optional(),
    status: z.enum(STATUSES).optional(),
    minValueCents: cents.optional(),
    maxValueCents: cents.optional(),
    createdFrom: instant.optional(),
    createdTo: instant.optional(),
  })
  .strict()
  .refine((f) => f.minValueCents === undefined || f.maxValueCents === undefined || f.minValueCents <= f.maxValueCents, {
    message: 'minValueCents must be <= maxValueCents',
  })
  .refine((f) => f.createdFrom === undefined || f.createdTo === undefined || f.createdFrom < f.createdTo, {
    message: 'createdFrom must be before createdTo',
  });

export const bulkMoveSchema = z.object({ targetStageId: stageId, filter: filterSchema.default({}) }).strict();
export type BulkMoveRequest = z.output<typeof bulkMoveSchema>;
export type BulkFilter = BulkMoveRequest['filter'];

export const idempotencyKey = z.string({ error: 'Idempotency-Key header is required' }).min(1).max(255);

/** SHA-256 over a fixed-order tuple, so key order and absent-vs-undefined fields never change the hash. */
export function requestHash({ targetStageId, filter: f }: BulkMoveRequest): Buffer {
  const tuple = [targetStageId, f.stageId, f.ownerId, f.status, f.minValueCents, f.maxValueCents, f.createdFrom, f.createdTo];
  return createHash('sha256').update(JSON.stringify(tuple.map((v) => v ?? null))).digest();
}

/** Snapshot predicate built only from filters that are present, all parameterized. */
export function snapshotQuery(jobId: string, ws: string, req: BulkMoveRequest, limit: number) {
  const params: unknown[] = [jobId, ws, req.targetStageId, limit];
  const where: string[] = [];
  const add = (sql: string, value: unknown) => where.push(sql.replace('?', `$${params.push(value)}`));
  const f = req.filter;
  if (f.stageId !== undefined) add('o.stage_id = ?', f.stageId);
  if (f.ownerId !== undefined) add('o.owner_id = ?', f.ownerId);
  if (f.status !== undefined) add('o.status = ?', f.status);
  if (f.minValueCents !== undefined) add('o.value_cents >= ?', f.minValueCents);
  if (f.maxValueCents !== undefined) add('o.value_cents <= ?', f.maxValueCents);
  if (f.createdFrom !== undefined) add('o.created_at >= ?', f.createdFrom);
  if (f.createdTo !== undefined) add('o.created_at < ?', f.createdTo);
  // No ORDER BY: sorting every match just to apply the limit is wasted work; the PK orders items anyway.
  const sql = `
    INSERT INTO bulk_job_items (job_id, opportunity_id, expected_version)
    SELECT $1, o.id, o.version FROM opportunities o
    WHERE o.workspace_id = $2 AND o.stage_id <> $3${where.map((w) => ` AND ${w}`).join('')}
    LIMIT $4`;
  return { sql, params };
}
