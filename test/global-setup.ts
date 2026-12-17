import pg from 'pg';
import { migrate } from '../scripts/migrate.js';
import { TEST_DATABASE_URL } from './env.js';

/** Fresh crm_test database per run, so every run starts from the same state. */
export default async function setup(): Promise<void> {
  const admin = new URL(TEST_DATABASE_URL);
  const name = admin.pathname.slice(1);
  admin.pathname = '/postgres';
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await client.end();
  await migrate(TEST_DATABASE_URL);
}
