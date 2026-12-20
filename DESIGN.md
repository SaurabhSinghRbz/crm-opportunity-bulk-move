# Design — Bulk stage move

One rule drives the design: **Postgres is the only source of truth**, and **every chunk is one transaction** that moves rows, writes their history and advances the cursor and counters together. There's no Redis or Kafka: every guarantee below must be transactional with the data change, and a second store would only add a dual-write gap.

```
POST /bulk-moves ─► one tx: job row + frozen snapshot (bulk_job_items) ─► 202 { jobId }   (+ NOTIFY)
worker loop     ─► BEGIN; claim job FOR UPDATE SKIP LOCKED; SAVEPOINT
                   CHUNK: move ≤500 rows + transitions + cursor + counters + pacing  (one statement)
                   COMMIT  ── a crash anywhere before this loses only this chunk
GET /bulk-moves/:id ─► committed counters + derived health
```

## 1. Chunking and the cursor

- **Snapshot at submit.** The matching ids and their `version` are frozen into `bulk_job_items(job_id, opportunity_id, expected_version)`. This happens in the job's own transaction, with `INSERT … SELECT … LIMIT 50001`; a 50,001st row rolls everything back with a 422.
- **A chunk** is `WHERE job_id = $1 AND opportunity_id > cursor_id ORDER BY opportunity_id LIMIT 500`. **The index that makes this cheap is the snapshot's primary key `(job_id, opportunity_id)`**: one range scan per chunk, with no OFFSET and no re-evaluation of the filter.
- **One CTE** does the whole chunk:
  - Updates the deals.
  - Inserts their transitions (from-stage via PG18 `RETURNING OLD.stage_id`).
  - Advances `cursor_id`, `moved` and `skipped`.
  - Marks the job `completed` and schedules the next run.

  The cursor commits with the data, so after a crash it can never disagree with it.
- **The job row lock is the lease.** If a worker dies, Postgres aborts its transaction and the job is claimable at once: no lease timeout, heartbeat or reaper. A hung worker is bounded by `statement_timeout` (5 s) and `idle_in_transaction_session_timeout` (10 s).
- **"Correct" after a kill at 30k/50k** means:
  - Every snapshot item is moved exactly once, or skipped because it was edited after submission.
  - Nothing outside the snapshot is touched.
  - `moved + skipped = total`.

  `scripts/verify-job.ts` checks these as five SQL invariants after every test and benchmark run.
- **A half-applied job** shows status `running` with `moved ≈ 30000`. Every moved deal is fully consistent. The job is deliberately not all-or-nothing: that would hold 50k row locks and block every manual edit in the workspace.

## 2. Idempotency

| | |
|---|---|
| Key | `(workspace_id, Idempotency-Key header)`. The header is required |
| Stored | `bulk_jobs`, `UNIQUE (workspace_id, idempotency_key)`, plus a SHA-256 `request_hash` of the validated body. It's committed with the job, so it survives any restart |
| Same key, same body | **202 with the same job**, `Idempotent-Replayed: true`. Never 409. Concurrent duplicates wait on the unique index, then read the winner |
| Same key, different body | 422 |
| Inside the job | A re-run chunk can't double-apply: the cursor commits with the moves, and a moved row no longer matches `expected_version` |

**Where a retry can still slip through:**
- **A client that mints a new key per retry.** That looks like a new intent.
- **Keys deleted with old jobs.** A very late replay would then create a new job.
- **Equivalent filters spelled differently.** These get a 422: it fails safe and never duplicates.

## 3. Concurrency on one opportunity

- **Every write bumps `version`.** A manual move is one statement (update + transition) with optional `If-Match` (409 if stale).
- **The bulk update is a compare-and-set:** `o.version = expected_version`. Rows that don't match count as `skipped`.
- **Manual first, then bulk:** the job skips the row, so the human edit stands.
- **Bulk first, then manual:** the manual move is simply the latest write. It waits at most one chunk (tens of ms) for the row lock.
- **Why the version and not the stage?** An unchanged version proves the deal still matches the filter, so we never move a deal someone just marked lost. The cost is that a harmless rename also skips. That's conservative, visible in `skipped`, and fixed by re-running.
- **No deadlocks:**
  - Only one chunk per workspace runs at a time.
  - Manual moves lock one row.
  - Workspaces don't share rows.
  - The worker's `lock_timeout = 1s` makes it back off rather than queue behind a long manual transaction.
- **Plans don't depend on statistics.** The chunk reaches deals by primary key only. A `workspace_id` predicate gave a brand-new, unanalyzed tenant a whole-workspace scan per chunk (3.5–4 s). Tests caught it.

## 4. Snapshot vs live set

**Snapshot.** The job moves what the user saw when they clicked. `total` never changes, so progress is honest, and anything over 50k gets a clean 422.

**Consequences:**
- Deals that *enter* the filter later are not moved; the user re-runs.
- Deals that *leave* it (any edit) are skipped.

**Cost:** writing up to 50k narrow rows during submit (about 0.5 s). A live keyset avoids that write, but its total drifts and it could move a deal after it stopped matching.

## 5. Isolation

| Mechanism | Where | Effect |
|---|---|---|
| One running job per workspace, FIFO | Partial unique index `bulk_jobs_one_running_per_ws`; a queued job is claimable only as its workspace's oldest active job | A tenant holds at most one worker slot; later jobs wait (`waitingForWorkspaceSlot`) |
| Round-robin claim | `ORDER BY last_progress_at NULLS FIRST` | A 1k job isn't stuck behind a 50k job |
| Pacing (token bucket) | `next_run_at = now() + chunk / WS_ROWS_PER_SEC` | Caps rows/s per workspace; the worker serves others in the gap |
| Small chunks, separate pools | `CHUNK_SIZE = 500`; API pool vs worker pool | Short row locks; bulk work can't take the API's connections |

Each mechanism has a test that fails when it is removed.

**The hole:** all workspaces share one Postgres instance (CPU, WAL, cache, vacuum).
- Pacing is fixed, not adaptive to database load.
- The cap counts jobs, not cost.
- A chunk that crashes the worker *process* (OOM) never records its attempt, so it would crash-loop instead of reaching `failed`.

## 6. What breaks at 10×

**500k-row move:**
- **First to fail:** the synchronous snapshot inside the request. It takes several seconds, hits the 10 s submit timeout under load, and makes a WAL burst.
- **Fix:** an async `snapshotting` phase in the worker, using keyset batches under one `REPEATABLE READ` snapshot, with the 202 returned immediately.

**20M opportunities in a workspace:**
- **What fails:**
  - Unselective filters scan 20M rows.
  - Moves are never HOT updates (`stage_id` is indexed), so vacuum pressure builds.
  - `stage_transitions` grows without bound.
- **Fixes, in order:**
  1. Hash-partition `opportunities` by workspace.
  2. A BRIN index on `created_at`.
  3. Per-table autovacuum.
  4. Monthly partitions for transitions.
  5. Delete snapshot rows after completion.

## 7. Another week, ranked

1. Async snapshot phase.
2. Adaptive pacing (AIMD on chunk latency).
3. Cancel endpoint.
4. Metrics and traces (chunk latency, queue age, skip rate).
5. Poison-chunk bisection.
6. Retention and partitioning.
7. Weighted fair share by plan tier.

## Assumptions

- **Workspaces and money:** one pipeline per workspace; money in `value_cents`, single currency.
- **Date filter:** applies to `created_at`, half-open `[from, to)`.
- **Over 50,000 matches is rejected,** never truncated.
- **Status follows the stage.**
  - Each stage has an `outcome` (`won`, `lost`, `none`).
  - Create, manual move and bulk move into a won/lost stage set that status; leaving one reopens the deal (`open`); `abandoned` survives moves between ordinary stages.
  - A composite FK `(workspace_id, stage_id, outcome) → stages` makes a mismatch impossible from any write path.
- **Lists use cursor (keyset) pagination**, not page/offset: deep pages cost the same, and pages stay stable while deals move between stages.
- **Workspaces, pipelines and owners are provisioned elsewhere** (seeded here). The API only uses their ids; `GET /stages` exists so clients can discover stage ids.
- **`X-Workspace-Id` is trusted** (no auth, per the brief).
