# CRM Opportunities — Bulk Stage Move

A small CRM opportunities API whose real subject is one operation: **move up to 50,000 filtered deals to another stage**. It runs as a background job that is:

- **Idempotent.** Retries never double-apply.
- **Resumable.** A killed worker loses at most one chunk.
- **Observable.** Progress reports committed state.
- **Correct under concurrent manual edits.**
- **Fair across tenants.**

**Stack:** Node.js 24 · TypeScript · NestJS 12 (Fastify adapter) · PostgreSQL 18 · `pg` (no ORM) · Zod · Vitest. Nothing else: Postgres is the queue.

Read **[DESIGN.md](DESIGN.md)** for the why, and **[BENCHMARKS.md](BENCHMARKS.md)** for measured numbers.

## Run it (one command)

```bash
git clone https://github.com/SaurabhSinghRbz/crm-opportunity-bulk-move.git
cd crm-opportunity-bulk-move
docker compose up --build
```

This starts Postgres 18, then applies migrations, seeds the 5 small workspaces, runs the test suite, and starts the API on `http://localhost:3000` (Swagger at `/docs`) and one worker. On a warm Docker cache everything is up and **21/21 tests** pass in about a minute. Postgres is exposed on host port **5433**.

Logs stream in the foreground, so the test results print as `test-1 | Tests 21 passed (21)`. To run in the background instead:

```bash
docker compose up --build -d
docker compose logs test               # test results
docker compose logs -f api worker      # follow the API and worker
docker compose ps -a                   # migrate, seed and test exit 0; postgres, api and worker stay up
```

> This compose file is for running the take-home with one command, not a production deployment. Production would use managed Postgres, secrets from a vault, tests in CI, and separately scaled API and worker deployments.

```bash
docker compose run --rm seed-large     # adds the 500k-opportunity workspace (~6 s)
docker compose run --rm test           # re-run the tests
docker compose kill worker             # crash the worker mid-job; progress freezes, then shows "stalled" after 30 s
docker compose start worker            # it resumes from the last committed chunk
docker compose down -v                 # stop everything and delete the database
```

### Without Docker (local Postgres 18)

```bash
cp .env.example .env                   # set DATABASE_URL
npm ci && npm run build
npm run migrate && npm run seed:small  # creates the database if missing
npm run start:api                      # :3000
npm run start:worker                   # separate terminal
npm test                               # builds, then runs against a fresh crm_test database
```

## API

- **Swagger UI:** http://localhost:3000/docs, served from [`docs/openapi.yaml`](docs/openapi.yaml).
- **Postman:** import [`docs/postman_collection.json`](docs/postman_collection.json) and the environment [`docs/postman_environment.json`](docs/postman_environment.json), then select **Bulk Move API**. Run it top to bottom or with the Collection Runner: test scripts pass ids along, and requests carry saved example responses.

### Getting ids for testing

Workspaces, pipelines and owners are provisioned by other services in a real CRM; here the seed creates them and the API only uses their ids. To find them:

| Id | Where it comes from |
|---|---|
| Workspace (`X-Workspace-Id`) | Fixed by the seed, the same on every machine (also in the Postman environment): `00000000-0000-4000-8000-000000000001` is the 500k workspace (`seed-large`); `…0002` to `…0006` are the small ones |
| Stage | `GET /stages` returns the workspace's pipeline in order, with each stage's `outcome`. Postman's **0. Discover ids** folder fills the stage variables from it |
| Owner | Every opportunity carries `ownerId`; take one from `GET /stages/:stageId/opportunities`. Postman saves one as `filterOwnerId` |

An opportunity is returned as `{ id, name, valueCents, status, stage: { id, name }, ownerId, version, createdAt, updatedAt }`. `ownerId` is a user id from the users service; this API stores only the id.

| Endpoint | Notes |
|---|---|
| `POST /opportunities` | `{ stageId, name, valueCents, ownerId, status? }` → 201. `status` is `open` (default) or `abandoned`; a deal created in Closed Won or Closed Lost gets `won` or `lost` from its stage |
| `PATCH /opportunities/:id/stage` | `{ stageId }`, optional `If-Match: <version>` → 200 (409 if stale). The response adds `transition: { from, to }` (`null` on a no-op) |
| `GET /stages` | The workspace's stages in pipeline order: `{ items: [{ id, name, position, outcome }] }`. Added so clients can discover stage ids |
| `GET /stages/:stageId/opportunities?cursor=&limit=` | Newest first, `limit` ≤ 200. Cursor pagination: omit `cursor` for page 1, then pass back the opaque `nextCursor` you received; `null` means the last page |
| `POST /bulk-moves` | Header `Idempotency-Key` (required). Body `{ targetStageId, filter: { stageId?, ownerId?, status?, minValueCents?, maxValueCents?, createdFrom?, createdTo? } }` → **202** `{ jobId, status, total, statusUrl }` |
| `GET /bulk-moves/:id` | Progress from committed counters: `status`, `health` (`queued` / `progressing` / `retrying` / `stalled` / `completed` / `failed`), `moved`, `skipped`, `percent`, `ratePerSec`, `etaSeconds`, `lastError`, … |

**Response codes:**
- **Retrying a submit** with the same key and body returns **202 with the same `jobId`** (and `Idempotent-Replayed: true`), never 409.
- **The same key with a different body** returns 422.
- **Over 50,000 matches** returns 422, and nothing is created.

```bash
WS=00000000-0000-4000-8000-000000000002
curl -s localhost:3000/bulk-moves -H "x-workspace-id: $WS" -H "idempotency-key: demo-1" \
  -H 'content-type: application/json' -d '{"targetStageId": 5, "filter": {"stageId": 1}}'
curl -s localhost:3000/bulk-moves/<jobId> -H "x-workspace-id: $WS"
npm run verify-job -- <jobId>          # checks the five correctness invariants for a job
```

On a fresh database, workspace `…0002` has stage ids `1–12`; check with `GET /stages`.

## Tests (`npm test`)

Tests run against a real Postgres (`crm_test`, recreated each run) and real API and worker **processes**. The kill tests send a real SIGKILL. Each core test fails if its safety mechanism is removed; this was checked by mutating the code:

| Test | Proves | Fails without |
|---|---|---|
| T1 | 20 concurrent identical submits → 1 job, 20 × 202, no 409 | Unique key / `ON CONFLICT` |
| T2–T4 | Key misuse → 422; keys scoped per workspace; replay after an API restart; over the limit → nothing left behind | Hash check, transactional snapshot |
| T5 | SIGKILL **between a chunk and its COMMIT** → exactly the committed chunks survive; a new worker finishes; invariants hold | Chunk + cursor atomicity |
| T6a/b | Manual edits after submit (before or racing the job) are never overwritten | Version compare-and-set |
| T7 | Two worker processes on one job → no double processing | `FOR UPDATE SKIP LOCKED` job lock |
| T8a/b | A small tenant finishes while a big job runs; a workspace runs its jobs one at a time, in submission order | Round-robin claim; partial unique index |
| T9a–d | lock_timeout → `retrying` → completes; transient errors back off; permanent → `failed` at once; endless transient → `failed` at `MAX_ATTEMPTS` | Savepoint + backoff + attempt cap |
| T10 | A dead worker shows as `stalled` from committed state | Derived health |
| T11 | Foundation: create, move with history, `If-Match`, keyset pagination, `GET /stages`, tenant scoping | — |
| T12a–c | Status follows stage on create, manual move and bulk move; the database rejects any mismatched row | Stage-outcome FK |

## Configuration (env)

| Var | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/crm` | |
| `PORT` | 3000 | API port |
| `API_POOL_MAX` | 10 | API connections |
| `WORKER_CONCURRENCY` | 4 | Worker loops (one pooled connection each) |
| `CHUNK_SIZE` | 500 | Rows per chunk transaction |
| `WS_ROWS_PER_SEC` | 5000 | Per-workspace pacing budget; `0` disables pacing |
| `MAX_ATTEMPTS` | 5 | Consecutive chunk failures before `failed` |
| `BACKOFF_BASE_S` / `BACKOFF_CAP_S` | 1 / 60 | Exponential backoff with jitter |
| `STALL_AFTER_S` | 30 | No committed progress for this long while due → `stalled` |
| `MAX_BULK` | 50000 | Largest allowed snapshot |

## What is and is not implemented

**Implemented:**
- The three foundation endpoints.
- The bulk move with all five properties.
- A deterministic seed (500k + 5 small workspaces).
- The invariant checker.
- Benchmark scripts (`bench/`).

**Not implemented** (out of scope per the brief, or listed in DESIGN.md §7):
- UI, authentication.
- Cancel, metrics endpoint.
- Async snapshotting for over 50k rows.
- Adaptive pacing.
- Retention or cleanup of finished snapshots.
