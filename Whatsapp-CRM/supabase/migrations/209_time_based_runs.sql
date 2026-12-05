-- 209: one row per slot a "Time-based" automation has run.
--
-- The sweep claims a slot with INSERT ... ON CONFLICT DO NOTHING before it
-- dispatches, so a slot runs once even with two servers or a restart.
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS automation_time_runs (
  automation_id UUID        NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  account_id    UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  slot_at       TIMESTAMPTZ NOT NULL,
  contacts      INTEGER     NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (automation_id, slot_at)
);

CREATE INDEX IF NOT EXISTS automation_time_runs_account_idx
  ON automation_time_runs (account_id, slot_at DESC);
