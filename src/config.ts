const num = (key: string, fallback: number): number => {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${key} must be a non-negative number, got "${raw}"`);
  return value;
};

export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/crm',
  port: num('PORT', 3000),
  apiPoolMax: num('API_POOL_MAX', 10),
  workerConcurrency: num('WORKER_CONCURRENCY', 4),
  chunkSize: num('CHUNK_SIZE', 500),
  // Per-workspace pacing budget; 0 disables pacing.
  wsRowsPerSec: num('WS_ROWS_PER_SEC', 5000),
  maxAttempts: num('MAX_ATTEMPTS', 5),
  backoffBaseS: num('BACKOFF_BASE_S', 1),
  backoffCapS: num('BACKOFF_CAP_S', 60),
  stallAfterS: num('STALL_AFTER_S', 30),
  maxBulk: num('MAX_BULK', 50_000),
  idlePollMs: num('IDLE_POLL_MS', 250),
  // Test-only fault injection; all disabled by default.
  faultKillAfterChunks: num('FAULT_KILL_AFTER_CHUNKS', 0),
  faultError: process.env.FAULT_ERROR ?? '',
  faultErrorTimes: num('FAULT_ERROR_TIMES', Number.MAX_SAFE_INTEGER),
} as const;
