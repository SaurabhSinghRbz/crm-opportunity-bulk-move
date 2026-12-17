-- A stage's outcome pins the status of every deal in it: won stages hold only won deals, lost stages only lost
-- deals, every other stage only open/abandoned ones. Enforced by one composite FK, so no write path can drift.

ALTER TABLE stages
  ADD COLUMN outcome text NOT NULL DEFAULT 'none' CHECK (outcome IN ('none', 'won', 'lost')),
  ADD UNIQUE (workspace_id, id, outcome);

UPDATE stages SET outcome = CASE name WHEN 'Closed Won' THEN 'won' WHEN 'Closed Lost' THEN 'lost' END
WHERE name IN ('Closed Won', 'Closed Lost');

-- Existing rows must match their stage before the FK below is validated: the same rule a move applies.
UPDATE opportunities o SET status = CASE s.outcome WHEN 'won' THEN 'won'::opp_status WHEN 'lost' THEN 'lost'::opp_status
                                    ELSE 'open'::opp_status END
FROM stages s
WHERE s.id = o.stage_id
  AND CASE s.outcome WHEN 'none' THEN o.status IN ('won', 'lost') ELSE o.status::text <> s.outcome END;

ALTER TABLE opportunities
  ADD COLUMN outcome text NOT NULL GENERATED ALWAYS AS (
    CASE status WHEN 'won' THEN 'won' WHEN 'lost' THEN 'lost' ELSE 'none' END) STORED,
  DROP CONSTRAINT opportunities_workspace_id_stage_id_fkey,
  ADD CONSTRAINT opportunities_stage_fkey
    FOREIGN KEY (workspace_id, stage_id, outcome) REFERENCES stages (workspace_id, id, outcome);
