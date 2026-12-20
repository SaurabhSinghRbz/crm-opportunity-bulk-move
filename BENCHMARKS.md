# Benchmarks

These are rough numbers, measured honestly on one laptop. Everything (Postgres, API, worker, load generator) ran on the same machine, so the processes compete with each other for CPU. Expect different absolute numbers on your hardware; the **ratios** (paced vs unpaced, baseline vs during-bulk) are the point.

## Environment

| | |
|---|---|
| CPU | Intel Core i7-1255U (10 cores / 12 threads, laptop part) |
| RAM | 16 GB |
| Disk | WD PC SN740 512 GB NVMe SSD |
| OS | Windows 11 Pro (10.0.26300) |
| PostgreSQL | 18.6, native Windows install, **stock settings**: `shared_buffers=128MB`, `work_mem=4MB`, `max_wal_size=1GB`, `synchronous_commit=on` |
| Node.js | 24.21.0 |
| App config | 1 API process (pool 10), 1 worker process (`WORKER_CONCURRENCY=4`, `CHUNK_SIZE=500`), `WS_ROWS_PER_SEC=5000` unless stated |
| Dataset | `seed:large`: 500,000 opportunities, 12 stages (22 / 16 / … / 1 %), created over 18 months, 50 owners. Plus 5 small workspaces (2,000–3,000 each). Seeding the 500k took **30.6 s** |

Sections 1–3 were measured against native Postgres. Section 4 repeats the main runs inside  on the same laptop.

## Method

- **Every bulk run moves exactly 50,000 rows.** `bench/lib.ts › exactFilter` takes the source stage holding 22% (about 110k rows) and cuts it with `createdFrom` at the 50,000th newest row, giving the filter `{ stageId, createdFrom }`. After each run the rows are moved back so every run starts from the same data.
- **Wall clock** runs from the job's `created_at` (start of the submit transaction) to `finished_at`, using database timestamps. **Processing** runs from `started_at` to `finished_at`. Submit latency is the HTTP round-trip of `POST /bulk-moves`, which includes freezing the 50k-row snapshot.
- **Every run is checked** with the five invariants (`scripts/verify-job.ts`).
- **Interactive load:** `bench/interactive.ts` sends a constant arrival rate of **50 requests/s per workspace**, to the 500k workspace and to a small workspace at the same time. The mix is 80% `GET /stages/:id/opportunities?limit=50` and 20% `PATCH /opportunities/:id/stage` on a random opportunity. Requests fire on schedule regardless of response time, so queueing shows up in the latencies. The baseline runs 20 s with no bulk job. "During bulk" measures only while a 50k move is running.

## 1. Bulk move of 50,000

| Mode | Runs | Submit (snapshot) | Wall clock | Processing | Throughput |
|---|---|---|---|---|---|
| Paced, 5,000 rows/s per workspace (default) | 3 | 748 / 931 / 787 ms | **11.42 / 11.53 / 11.47 s** | 10.79 / 10.78 / 10.77 s | ~4,360 rows/s |
| Unpaced (`WS_ROWS_PER_SEC=0`) | 3 | 777 / 579 / 475 ms | **4.03 / 4.66 / 4.38 s** | 3.35 / 4.09 / 3.90 s | ~11,500 rows/s |

All 6 runs: `moved = 50,000`, `skipped = 0`, all invariants true. Unpaced, one chunk of 500 rows takes about 35–40 ms (move + 500 transition inserts + cursor, one transaction), with `synchronous_commit=on`.

## 2. Interactive latency during a 50k bulk move (ms)

| Scenario | Workspace | n | p50 | p95 | p99 | max | errors |
|---|---|---|---|---|---|---|---|
| Baseline, no bulk job | same (500k) | 1000 | 4.9 | 7.0 | 9.5 | 194.7 | 0 |
| | other (small) | 999 | 4.7 | 7.1 | 10.0 | 103.6 | 0 |
| **During bulk, paced** (run 1) | same (500k) | 581 | 4.3 | **7.0** | **10.7** | 83.0 | 0 |
| | other (small) | 580 | 4.1 | **6.8** | **8.5** | 79.6 | 0 |
| **During bulk, paced** (run 2) | same (500k) | 574 | 4.2 | **7.0** | **10.7** | 195.2 | 0 |
| | other (small) | 573 | 4.3 | **7.0** | **42.6** | 109.2 | 0 |
| During bulk, **unpaced** | same (500k) | 212 | 3.5 | 11.8 | **85.0** | 125.3 | 0 |
| | other (small) | 211 | 3.4 | 6.6 | 13.0 | 102.3 | 0 |

**Reading this:**
- **With the default pacing,** p95 and p99 in the *same* workspace stay at baseline (7.0 / 10.7 vs 7.0 / 9.5). The bulk job costs interactive users there essentially nothing.
- **With pacing off,** the job finishes about 2.6× faster, but same-workspace p99 grows about 9× (85 ms), because manual moves queue behind chunk row locks and WAL flushes. That trade-off is what `WS_ROWS_PER_SEC` controls.
- **The other workspace** stays near baseline in all modes. One paced run shows a p99 of 42.6 ms; with about 570 samples that's the slowest 6 requests, and the max values (~80–110 ms) appear in the baseline too. On this machine the outliers come from the shared laptop CPU, not from lock contention. The unpaced rows have only about 210 samples (the job lasts about 4 s), so their p99 is about 2 requests: treat it as indicative.
- **4–5 records were `skipped` in each during-bulk run.** The load generator's random manual moves hit rows in the snapshot before the job reached them, and the version check left the human's edit in place, as designed.

## 3. Kill and resume

`bench/kill-resume.ts` does the following:
1. Submits a 50k move and starts a worker (paced).
2. Polls committed progress and sends **SIGKILL** to the worker once at least 30,000 rows are committed.
3. Restarts a worker and times how long the job takes to complete.

| Run | Committed at kill | Transitions at kill | Resume → completed | Final | Invariants |
|---|---|---|---|---|---|
| 1 | 30,000 | 30,000 | **5.10 s** | 50,000 moved, 0 skipped | all 5 true |
| 2 | 30,000 | 30,000 | **5.12 s** | 50,000 moved, 0 skipped | all 5 true |

- **No time is spent waiting for a lease.** The killed worker's job lock disappears with its connection, so the new worker continues from `cursor_id` straight away.
- **The resume time is mostly the pacing budget:** the remaining 20,000 rows at 5,000 rows/s take 4 s, plus about 1 s of process start.
- **The proof of correctness** is the invariant output: the counters and the cursor agree with the transitions written at kill time, and after resume every row was moved exactly once.
- **Killing between a chunk statement and its COMMIT** (the worst case) is covered deterministically by test T5.

## 4. Inside Docker (`docker compose up --build`)

Same laptop, Docker Desktop 29.10 (Linux VM: 12 CPUs, 2 GB RAM), the `postgres:18` image (18.7, stock settings), Node 24.24 in the app image. Default config, paced at 5,000 rows/s.

| Measurement | Result |
|---|---|
| Cold `up --build` → Postgres healthy, migrated, seeded, **18/18 tests** passed | 36–51 s across runs (image layers cached; a first build also runs `npm ci`) |
| `seed-large` (500,000 opportunities) | 5.2–5.8 s |
| Bulk move of 50,000, 3 runs | **10.40 / 10.30 / 10.34 s** wall clock, ~4,830 rows/s, submit 144–380 ms, invariants true |
| Interactive, baseline (same / other workspace) | p95 5.0 / 5.0 ms, p99 8.8 / 8.6 ms, 0 errors |
| Interactive, during the 50k move (same / other) | p95 **4.3** / 4.0 ms, p99 **7.4** / 5.7 ms, 0 errors (4 deals skipped: the load generator's own edits) |
| Kill and resume (`bench:kill-resume`) | killed at 30,000 committed, resumed to completion in **4.54 s**, all 5 invariants true |
| `docker compose kill worker` mid-job (SIGKILL to the container) | `moved` froze at 12,000, health turned `stalled` after 30 s, `docker compose start worker` finished it; all 5 invariants true |

Slightly faster than native on this machine, likely because the Linux Postgres build commits more cheaply than the Windows one (not profiled). The ratios match sections 1–3.

## Reproduce

```bash
npm run build
npm run seed:large                      # once
npm run start:api                       # terminal 1 (API_URL defaults to http://localhost:3000)
npm run start:worker                    # terminal 2; WS_ROWS_PER_SEC=0 for the unpaced rows
npm run bench:bulk -- 3                 # table 1
npm run bench:interactive               # baseline
npm run bench:interactive -- --with-bulk
# stop the worker first: this script starts and kills its own
npm run bench:kill-resume
```

Inside Docker, run the same scripts in a one-off container on the compose network:

```bash
docker compose run --rm seed-large
docker compose run --rm -e API_URL=http://api:3000 api node dist/bench/bulk-run.js 3
docker compose run --rm -e API_URL=http://api:3000 api node dist/bench/interactive.js --with-bulk
docker compose stop worker   # kill-resume starts and kills its own workers
docker compose run --rm -e API_URL=http://api:3000 api node dist/bench/kill-resume.js
docker compose start worker
```

**Not measured:**
- CPU and memory per process.
- Postgres lock-wait statistics.
- Multiple concurrent large tenants.
