-- 224: a durable count of wrong tries to find a form confirmation again.
--
-- The public "find your confirmation" page asks for a reference plus the last 4
-- digits of a phone number. Its per-reference limit lives in memory, so a restart
-- or a second server process would give an attacker a fresh set of guesses.
-- This table keeps the count in the database, per form table and reference.
-- A reference is locked for 24 hours after 10 wrong tries; a right answer does
-- not reset the count inside the window. Rows are only ever created for a
-- reference that exists, so the table cannot be filled by guessing random ones.
-- Read and written with raw SQL by the route, which carries on with its
-- in-memory limits if this table is missing on a server that has not run it.
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS form_lookup_failures (
  table_id     UUID        NOT NULL REFERENCES data_tables(id) ON DELETE CASCADE,
  public_ref   TEXT        NOT NULL,
  failures     INTEGER     NOT NULL DEFAULT 0,
  window_start TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (table_id, public_ref)
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'form_lookup_failures_failures_check') THEN
    ALTER TABLE form_lookup_failures
      ADD CONSTRAINT form_lookup_failures_failures_check CHECK (failures >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'form_lookup_failures_ref_check') THEN
    ALTER TABLE form_lookup_failures
      ADD CONSTRAINT form_lookup_failures_ref_check CHECK (char_length(public_ref) <= 40);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS form_lookup_failures_updated_idx ON form_lookup_failures (updated_at);
