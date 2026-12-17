import { type DynamicModule, Inject, Injectable, Module, type OnApplicationShutdown } from '@nestjs/common';
import type pg from 'pg';
import { createPool, type Role } from './pool.js';

export const PG = Symbol('PG');

@Injectable()
class PoolCloser implements OnApplicationShutdown {
  constructor(@Inject(PG) private readonly pool: pg.Pool) {}

  onApplicationShutdown(): Promise<void> {
    return this.pool.end();
  }
}

@Module({})
export class DbModule {
  static forRole(role: Role, max: number): DynamicModule {
    return {
      module: DbModule,
      global: true,
      providers: [{ provide: PG, useFactory: () => createPool(role, max) }, PoolCloser],
      exports: [PG],
    };
  }
}
