-- 248: Lead AI step 7b - "May be fake" on leads
--
-- Lead AI checks each new lead against plain rules (no AI): a number that
-- cannot be real (too short, all one digit, 1234567890...), a test name or
-- a throwaway email, or the same person coming in again and again in one
-- day. A lead that matches gets a row here with the reasons. Lead AI then does not assign it
-- or follow it up, and it goes to the bottom of the pool. A person can say
-- "Not fake": the row keeps who and when, and that lead is never flagged
-- again. Nothing is ever deleted or closed because of this table. Reports
-- count flagged leads per ad and source.
--
-- Its own table, not columns on leads: most leads never get a row, and the
-- check can change without touching the leads table. One row per lead. Removing
-- the lead or the account removes its row; a member who cleared a flag
-- cannot be deleted while the row exists (ON DELETE RESTRICT, migration 132).
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS lead_fake_flags (
  lead_id     UUID         PRIMARY KEY REFERENCES leads(id) ON DELETE CASCADE,
  account_id  UUID         NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  reasons     TEXT[]       NOT NULL DEFAULT '{}',
  flagged_at  TIMESTAMPTZ,
  cleared_by  UUID         REFERENCES users(id) ON DELETE RESTRICT,
  cleared_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_fake_flags_reasons_check') THEN
    ALTER TABLE lead_fake_flags
      ADD CONSTRAINT lead_fake_flags_reasons_check CHECK (cardinality(reasons) <= 10);
  END IF;
  -- Flagged means it has reasons; a cleared flag is never flagged.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_fake_flags_state_check') THEN
    ALTER TABLE lead_fake_flags
      ADD CONSTRAINT lead_fake_flags_state_check CHECK (
        (flagged_at IS NULL OR cardinality(reasons) > 0) AND (cleared_at IS NULL OR flagged_at IS NULL)
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS lead_fake_flags_account_flagged
  ON lead_fake_flags (account_id, flagged_at)
  WHERE flagged_at IS NOT NULL;
