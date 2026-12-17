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

export const listQuery = z.object({
  cursor: id.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
