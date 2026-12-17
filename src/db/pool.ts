import pg from 'pg';
import { config } from '../config.js';

// int8 → number: counts and bigint ids stay far below 2^53.
pg.types.setTypeParser(20, Number);

export type Role = 'api' | 'worker';

const TIMEOUTS_MS: Record<Role, { statement: number; lock: number }> = {
  api: { statement: 2_000, lock: 0 },
  worker: { statement: 5_000, lock: 1_000 },
};

export function createPool(role: Role, max: number): pg.Pool {
  const t = TIMEOUTS_MS[role];
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max,
    application_name: role,
    keepAlive: true,
    options: `-c statement_timeout=${t.statement} -c lock_timeout=${t.lock} -c idle_in_transaction_session_timeout=10000`,
  });
  pool.on('error', (err) => console.error(`[${role}] idle pg client error: ${err.message}`));
  return pool;
}
