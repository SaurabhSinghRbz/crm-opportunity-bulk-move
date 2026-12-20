import { z } from 'zod';
import { uuid } from '../common/http.js';

export const STATUSES = ['open', 'won', 'lost', 'abandoned'] as const;

const id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const stageId = z.number().int().positive().max(2_147_483_647);

export const createSchema = z
  .object({
    stageId,
    name: z.string().trim().min(1).max(200),
    valueCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    // won/lost come only from a closed stage; elsewhere a deal is open unless created as abandoned.
    status: z.enum(['open', 'abandoned']).optional(),
    ownerId: uuid,
  })
  .strict();
export type CreateOpportunity = z.output<typeof createSchema>;

export const idParam = id;
export const moveSchema = z.object({ stageId }).strict();
export const ifMatchHeader = z
  .string()
  .regex(/^"?\d{1,10}"?$/, 'If-Match must be an integer version')
  .transform((s) => Number(s.replaceAll('"', '')))
  .optional();

// Opaque to clients: they pass back the nextCursor they were given. Encodes the last id seen.
export const encodeCursor = (lastId: number) => Buffer.from(`id:${lastId}`).toString('base64url');
const cursor = z.string().max(64).transform((raw, ctx) => {
  const m = /^id:(\d{1,15})$/.exec(Buffer.from(raw, 'base64url').toString());
  if (!m) ctx.addIssue({ code: 'custom', message: 'invalid cursor: pass back nextCursor unchanged' });
  return m ? Number(m[1]) : 0;
});

export const listQuery = z.object({
  cursor: cursor.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
