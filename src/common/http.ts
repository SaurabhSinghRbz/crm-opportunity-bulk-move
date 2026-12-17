import {
  type ArgumentsHost,
  BadRequestException,
  Catch,
  createParamDecorator,
  type ExceptionFilter,
  type ExecutionContext,
  HttpException,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { isTransient, pgCode } from '../db/pg-errors.js';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const uuid = z.string().regex(UUID_RE, 'must be a uuid').transform((s) => s.toLowerCase());

export const Workspace = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const id = ctx.switchToHttp().getRequest<FastifyRequest>().headers['x-workspace-id'];
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new BadRequestException('X-Workspace-Id header must be a uuid');
  return id.toLowerCase();
});

export function parse<T extends z.ZodType>(schema: T, data: unknown): z.output<T> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  throw new BadRequestException({
    message: 'invalid request',
    issues: result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
  });
}

const PG_STATUS: Record<string, [number, string]> = {
  '23503': [422, 'referenced stage does not exist in this workspace'],
  '22003': [400, 'numeric value out of range'],
  '22P02': [400, 'invalid input value'],
};

@Catch()
export class ErrorFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost): void {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    if (err instanceof HttpException) {
      const body = err.getResponse();
      reply.status(err.getStatus()).send(typeof body === 'string' ? { message: body } : body);
      return;
    }
    const mapped = PG_STATUS[pgCode(err) ?? ''];
    if (mapped) {
      reply.status(mapped[0]).send({ message: mapped[1] });
      return;
    }
    const status = isTransient(err) ? 503 : 500;
    console.error(`[api] ${status}:`, (err as Error)?.message ?? err);
    reply.status(status).send({ message: status === 503 ? 'temporarily unavailable, retry' : 'internal error' });
  }
}
