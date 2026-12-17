# Design — Bulk stage move

One rule drives the design: **Postgres is the only source of truth** for job state, dedupe state and progress, and **every chunk of work is one transaction** that moves rows, writes their history, and advances the cursor and counters together. There's no Redis or Kafka, because every guarantee below has to be transactional with the data change, and a second store would only add a dual-write gap.

```
POST /bulk-moves ──► one tx: job row + frozen snapshot (bulk_job_items) ──► 202 { jobId }
                                                                     │ NOTIFY
worker loop ──► BEGIN; claim job (FOR UPDATE SKIP LOCKED); SAVEPOINT ─┘
               CHUNK: move ≤500 rows + transitions + cursor + counters + pacing   (1 statement)
               COMMIT   ── a crash anywhere before this line loses only this chunk
GET /bulk-moves/:id ──► committed counters + derived health (never blocks: MVCC)
```

## 1. Chunking and how the cursor survives a restart

- **At submit,** the matching ids and their `version` are frozen into `bulk_job_items(job_id, opportunity_id, expected_version)`. This happens in the same transaction as the job row, using one `INSERT … SELECT … LIMIT 50001`: if the 50,001st row exists, the whole transaction rolls back with a 422, so no job and no partial snapshot are left behind.
- **A chunk** is the next 500 items after `bulk_jobs.cursor_id`:
  `WHERE job_id = $1 AND opportunity_id > $cursor ORDER BY opportunity_id LIMIT 500`.
  **The index that makes this cheap is the snapshot's primary key `(job_id, opportunity_id)`.** Each chunk is a single range scan, with no OFFSET and no re-evaluation of the filter.
- **One CTE does all the work** (`worker.sql.ts › CHUNK`):
  - Updates the opportunities.
  - Inserts their transitions, getting the from-stage via PG18 `RETURNING OLD.stage_id`.
  - Advances `cursor_id`, `moved` and `skipped`.
  - Sets `completed` when `moved + skipped = total`.
  - Schedules the next chunk (pacing).

  The cursor and the moves commit atomically, so after a crash there's never a cursor that disagrees with the data.
- **The job row lock is the lease.** The claim takes `FOR UPDATE SKIP LOCKED` on the job row inside the chunk's transaction:
  - If the worker dies, its connection closes, Postgres aborts the transaction, and the job can be claimed immediately. There's no lease timeout, heartbeat, reaper or fencing token.
  - A worker that hangs but stays alive is bounded by `statement_timeout` (5 s) and `idle_in_transaction_session_timeout` (10 s).
- **What "correct" means after a kill at 30k of 50k:**
  - Every snapshot item ends either moved exactly once by this job, or skipped because its version changed after submission.
  - Nothing outside the snapshot is touched.
  - `moved + skipped = total`.
  - These are the five SQL invariants in `scripts/verify-job.ts`. Tests and benchmarks run them after every job.
- **What a half-applied job looks like:** status `running` with `moved ≈ 30000`. Each moved record is fully consistent (stage and history together). The set is deliberately **not** all-or-nothing: atomicity over 50k rows would hold 50k row locks for the whole job and block every manual edit in the workspace.

## 2. Idempotency model

| | |
|---|---|
| Key | `(workspace_id, Idempotency-Key header)`. The header is required |
| Stored | `bulk_jobs`, `UNIQUE (workspace_id, idempotency_key)`, plus `request_hash` (SHA-256 of a fixed-order tuple of the validated body) |
| Survives restarts | It's committed in the same transaction as the job and its snapshot. A key exists if and only if its job exists |
| Same key, same body | **202 with the same job** and `Idempotent-Replayed: true`. Never 409. Concurrent duplicates block on the unique index until the winner commits, then read it |
| Same key, different body | 422 (the IETF Idempotency-Key draft's code for key misuse) |
| During processing | A replayed or duplicated chunk cannot double-apply. The cursor and moves commit together, and a row already moved no longer matches `expected_version` |

**Where a retry can still slip through:**
1. **A client that generates a new key per retry.** The server can't tell a retry from a new intent; deduping by body hash would block a legitimate repeat of the same move.
2. **Key retention.** Keys live as long as their job rows. If old jobs were purged, a very late replay would create a new job.
3. **Equivalent bodies that hash differently.** For example `"createdFrom": "2026-01-01"` vs `"…T00:00:00Z"` are normalized and fine, but a different but equivalent filter, such as a value range spelled two ways, gets a 422. That fails safe; it never duplicates.

## 3. Concurrency on a single opportunity

- **Every mutation increments `version`.** A manual move is a single statement: `UPDATE … SET stage_id, version+1 … RETURNING OLD.stage_id` plus the transition insert, with an optional `If-Match` that returns 409 if stale.
- **The bulk update is a compare-and-set:** `WHERE o.id = b.opportunity_id AND o.version = b.expected_version`. Rows that don't match are counted as `skipped`.
- **Manual first, then bulk:** the version has changed, so the job skips the row. The human edit stands.
- **Bulk first, then manual:** the manual move runs after the chunk commits and wins as the latest write. A manual move that arrives while a chunk holds the row waits at most one chunk (about 500 rows, tens of milliseconds).
- **Why the version and not just the stage?** An unchanged version also proves the row still matches the filter (status, owner and value are unchanged), so we never move a deal someone marked `lost` in the meantime. The cost is that a harmless edit, like a rename, also causes a skip. That's conservative, visible in `skipped`, and fixed by re-running.
- **Plans don't depend on statistics.** The chunk reaches `opportunities` only by primary key, with no `workspace_id` predicate. The snapshot is already workspace-scoped and a row's workspace never changes. With that predicate, a brand-new tenant (no planner stats, estimated at 1 row) got a whole-workspace scan nested against the batch, which took 3.5–4 s per chunk. Tests caught it.
- **No deadlocks:**
  - Within a workspace only one chunk runs at a time (the per-workspace cap plus the job lock).
  - Manual moves lock one row.
  - Workspaces have disjoint rows.
  - The worker uses `lock_timeout = 1s`, so it gives way to a long manual transaction and retries with backoff, rather than queueing behind it.

## 4. Snapshot vs live set

**Snapshot.** The job moves what the user saw when they clicked: an exact, immutable `total`, honest progress (the denominator never moves), and a clean 422 over 50k.

**Consequences:**
- Records that **enter** the filter after submission are not moved; the user re-runs.
- Records that **leave** it after submission (by any edit) are skipped, because their version changed.

**Cost:** writing up to 50k narrow rows inside the submit request (about 0.5 s on my machine; see BENCHMARKS.md).

**Alternative:** a live keyset over `opportunities` re-evaluating the filter avoids that write. But then the total drifts during the job, progress can't be honest, and a record could be moved after the user changed it to *not* match.

## 5. Isolation

**Implemented mechanisms:**

| Mechanism | Where | Effect |
|---|---|---|
| One running job per workspace, in submission order | Partial unique index `bulk_jobs_one_running_per_ws`; the claim takes a queued job only if it is its workspace's oldest active job | One tenant uses at most one worker slot; later jobs wait as `queued` (the endpoint shows `waitingForWorkspaceSlot`) and run first-in, first-out |
| Round-robin claim | `ORDER BY last_progress_at NULLS FIRST` | The least-recently-served job goes next, so a 1k job isn't stuck behind a 50k job (tested with a single worker loop) |
| Pacing (token bucket) | `next_run_at = now() + chunk / WS_ROWS_PER_SEC` | Caps rows/s per workspace. The worker doesn't sleep; it serves other workspaces in the gap |
| Small chunks | `CHUNK_SIZE = 500` | Bounds row-lock hold time for interactive writers |
| Separate pools | API pool (10) vs worker pool (= loops) | Bulk work can't take the API's connections |
| Submit serialization | `pg_advisory_xact_lock(workspace)` at submit | One tenant can't fan out heavy snapshot queries across the API pool |

**The hole:** every workspace still shares one Postgres instance: CPU, WAL, buffer cache, autovacuum.
- The cap counts **jobs**, not **cost**, so pacing is the only brake on a tenant's write rate, and it is fixed, not adaptive to database load.
- A chunk that crashes the worker *process* itself (OOM, say) never records its attempt, so it would crash-loop instead of reaching `failed`.

## 6. What breaks at 10×

**500k-row move:**
- **The first thing to fail is the synchronous snapshot inside the request.**
  - The `INSERT … SELECT` of 500k items takes several seconds and exceeds the 10 s submit timeout under load.
  - It produces a WAL burst and holds an API connection.
- **Fix:** an async `snapshotting` phase in the worker, writing items in keyset batches under one `REPEATABLE READ` snapshot. Return 202 immediately, with the total as "pending".
- At 5k rows/s pacing, the move itself takes about 100 s, which is fine. The pacing rate becomes the product decision.

**20M opportunities in one workspace:**
- Unselective filters mean a scan of 20M rows on every submit.
- Every move updates `opp_ws_stage_id`, so updates are never HOT. That means index churn and vacuum pressure on the hottest table.
- `stage_transitions` grows without bound.
- **Fixes, in order:**
  1. Hash-partition `opportunities` by workspace (big tenants get their own partitions).
  2. A BRIN index on `created_at` for date filters.
  3. Per-table autovacuum settings.
  4. Monthly partitions for `stage_transitions`.
  5. Delete `bulk_job_items` when a job finishes.

## 7. Another week, ranked

1. Async snapshot phase (removes the 10× failure above).
2. Adaptive pacing (AIMD on chunk latency or DB load) instead of a fixed rows/s.
3. Cancel endpoint (`status = cancelled`; the cursor makes this trivial).
4. Metrics (chunk duration histogram, queue depth and age, skipped rate) and traces.
5. Poison-chunk bisection: on repeated failure, split the chunk to isolate and fail one row instead of the job.
6. Retention: drop snapshot rows after completion; partition transitions.
7. Weighted fair share across workspaces by plan tier.

## Assumptions

- **One pipeline per workspace.** Its ordered `stages` are the pipeline.
- **Money** is `value_cents bigint` in a single currency.
- **The date filter** is `created_at`, half-open `[from, to)`.
- **Over 50,000 matches is rejected,** never silently truncated.
- **Status follows the stage.** Each stage has an `outcome` (`won`, `lost` or `none`):
  - **Moves:** a create, manual move or bulk move into a won/lost stage sets that status, and moving out of one reopens the deal (`open`). `abandoned` is kept between ordinary stages.
  - **Enforcement:** a composite FK `(workspace_id, stage_id, outcome) → stages` makes a mismatched row impossible from any write path, including raw SQL.
- **`X-Workspace-Id` is trusted** (no auth, per the brief).
