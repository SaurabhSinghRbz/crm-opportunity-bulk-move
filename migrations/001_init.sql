-- Columns are ordered widest-first (8-byte, 16-byte uuid, 4-byte, varlena) to minimise alignment padding.

CREATE TYPE opp_status AS ENUM ('open', 'won', 'lost', 'abandoned');
CREATE TYPE job_status AS ENUM ('queued', 'running', 'completed', 'failed');

-- One pipeline per workspace: its ordered stages are the pipeline.
CREATE TABLE stages (
  id           int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid     NOT NULL,
  position     smallint NOT NULL,
  name         text     NOT NULL,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, position)
);

CREATE TABLE opportunities (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  value_cents  bigint      NOT NULL CHECK (value_cents >= 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  workspace_id uuid        NOT NULL,
  owner_id     uuid        NOT NULL,
  stage_id     int         NOT NULL,
  version      int         NOT NULL DEFAULT 1,
  status       opp_status  NOT NULL DEFAULT 'open',
  name         text        NOT NULL,
  FOREIGN KEY (workspace_id, stage_id) REFERENCES stages (workspace_id, id)
);
-- Keyset list-by-stage, and the snapshot's entry point when a stage filter is given.
CREATE INDEX opp_ws_stage_id ON opportunities (workspace_id, stage_id, id);

-- Append-only audit; no FKs on purpose (written only alongside an already-checked update).
CREATE TABLE stage_transitions (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  opportunity_id bigint      NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  workspace_id   uuid        NOT NULL,
  bulk_job_id    uuid,
  from_stage_id  int         NOT NULL,
  to_stage_id    int         NOT NULL,
  CHECK (from_stage_id <> to_stage_id)
);

CREATE TABLE bulk_jobs (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  cursor_id        bigint      NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  next_run_at      timestamptz NOT NULL DEFAULT now(),
  started_at       timestamptz,
  last_progress_at timestamptz,
  finished_at      timestamptz,
  workspace_id     uuid        NOT NULL,
  target_stage_id  int         NOT NULL,
  total            int         NOT NULL DEFAULT 0,
  moved            int         NOT NULL DEFAULT 0,
  skipped          int         NOT NULL DEFAULT 0,
  status           job_status  NOT NULL DEFAULT 'queued',
  attempts         smallint    NOT NULL DEFAULT 0,
  idempotency_key  text        NOT NULL,
  request_hash     bytea       NOT NULL,
  filter           jsonb       NOT NULL,
  last_error       text,
  UNIQUE (workspace_id, idempotency_key),
  FOREIGN KEY (workspace_id, target_stage_id) REFERENCES stages (workspace_id, id)
);
-- The per-workspace cap, enforced by the database rather than by worker memory.
CREATE UNIQUE INDEX bulk_jobs_one_running_per_ws ON bulk_jobs (workspace_id) WHERE status = 'running';
CREATE INDEX bulk_jobs_runnable ON bulk_jobs (next_run_at) WHERE status IN ('queued', 'running');

-- The frozen snapshot. The PK is the chunking index: each chunk is one range scan after the cursor.
CREATE TABLE bulk_job_items (
  job_id           uuid   NOT NULL,
  opportunity_id   bigint NOT NULL,
  expected_version int    NOT NULL,
  PRIMARY KEY (job_id, opportunity_id)
);
