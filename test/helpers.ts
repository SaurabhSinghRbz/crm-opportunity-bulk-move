import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import pg from 'pg';
import { seedWorkspace } from '../scripts/seed.js';
import { verifyJob } from '../scripts/verify-job.js';
import { TEST_DATABASE_URL } from './env.js';

export const db = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 10 });
const workers = new Set<ChildProcess>();

type Env = Record<string, string | number>;

/** Spawns a compiled entrypoint against the test database and resolves once it prints its ready line. */
async function spawnProcess(entry: string, ready: RegExp, env: Env): Promise<{ proc: ChildProcess; match: RegExpMatchArray }> {
  const proc = spawn(process.execPath, [entry], {
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL, ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v)])) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stderr!.on('data', (d) => (output += d));
  if (process.env.TEST_LOGS) {
    proc.stdout!.pipe(process.stderr);
    proc.stderr!.pipe(process.stderr);
  }
  return new Promise((resolve, reject) => {
    proc.stdout!.on('data', (d) => {
      output += d;
      const match = output.match(ready);
      if (match) resolve({ proc, match });
    });
    proc.once('exit', (code) => reject(new Error(`${entry} exited (${code}) before ready:\n${output}`)));
  });
}

export type Api = { proc: ChildProcess; url: string };

export async function startApi(env: Env = {}): Promise<Api> {
  const { proc, match } = await spawnProcess('dist/src/main.js', /api listening on (\d+)/, { PORT: 0, ...env });
  return { proc, url: `http://127.0.0.1:${match[1]}` };
}

export async function startWorker(env: Env = {}): Promise<ChildProcess> {
  const { proc } = await spawnProcess('dist/src/worker.js', /worker ready/, { WS_ROWS_PER_SEC: 0, IDLE_POLL_MS: 50, ...env });
  workers.add(proc);
  proc.once('exit', () => workers.delete(proc));
  return proc;
}

export async function kill(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = once(proc, 'exit');
  proc.kill('SIGKILL');
  await exited;
}

/** Per-test cleanup: kill workers (the file's API stays up) and retire unfinished jobs. */
export async function killAll(): Promise<void> {
  await Promise.all([...workers].map(kill));
  // Neutralize leftovers so a later test's worker never picks up this test's jobs.
  await db.query(`UPDATE bulk_jobs SET status = 'failed', last_error = 'test cleanup' WHERE status IN ('queued', 'running')`);
}

export async function workspace(n: number): Promise<{ ws: string; stages: number[] }> {
  const ws = randomUUID();
  const client = await db.connect();
  try {
    return { ws, stages: await seedWorkspace(client, ws, n) };
  } finally {
    client.release();
  }
}

export async function call(api: Api, method: string, path: string, ws: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(api.url + path, {
    method,
    headers: { 'x-workspace-id': ws, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
}

export const submit = (api: Api, ws: string, key: string, body: unknown) =>
  call(api, 'POST', '/bulk-moves', ws, body, { 'idempotency-key': key });

export const progress = async (api: Api, ws: string, jobId: string) => (await call(api, 'GET', `/bulk-moves/${jobId}`, ws)).body;

export async function waitFor<T>(fn: () => Promise<T>, done: (v: T) => boolean, timeoutMs = 60_000, everyMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

export const waitForStatus = (api: Api, ws: string, jobId: string, status: string, timeoutMs?: number) =>
  waitFor(() => progress(api, ws, jobId), (p) => p.status === status, timeoutMs);

export async function expectInvariants(jobId: string): Promise<void> {
  const result = await verifyJob(db, jobId);
  const failed = Object.entries(result).filter(([, ok]) => !ok);
  if (failed.length) throw new Error(`invariants failed for ${jobId}: ${failed.map(([k]) => k).join(', ')}`);
}

export async function job(jobId: string) {
  return (await db.query('SELECT * FROM bulk_jobs WHERE id = $1', [jobId])).rows[0];
}
