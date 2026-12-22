-- 243: Lead AI step 3 - the promise tracker.
--
-- A follow-up can now say where it came from and whether the team was
-- reminded about it:
--   source            'customer_words' (the customer said "I'll pay on
--                     Friday") or 'staff_words' (a team member wrote
--                     "I'll send the quote tomorrow"); NULL for every
--                     follow-up made by hand or by older code.
--   source_message_id the message the words came from. One message makes at
--                     most one follow-up of each source, so a second pass
--                     over the same chat never makes a second one.
--   source_quote      the words themselves, short, shown on the lead page.
--   reminded_at       when its owner was told it had passed its time.
--   escalated_at      when a supervisor (or owner) was told it was still
--                     not done a day later.
--
-- The columns are read and written with plain SQL, so a server without this
-- migration keeps working (it just never reminds). Safe to run twice.

ALTER TABLE follow_ups ADD COLUMN IF NOT EXISTS source text;
ALTER TABLE follow_ups ADD COLUMN IF NOT EXISTS source_message_id uuid;
ALTER TABLE follow_ups ADD COLUMN IF NOT EXISTS source_quote text;
ALTER TABLE follow_ups ADD COLUMN IF NOT EXISTS reminded_at timestamptz;
ALTER TABLE follow_ups ADD COLUMN IF NOT EXISTS escalated_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'follow_ups_source_check') THEN
    ALTER TABLE follow_ups ADD CONSTRAINT follow_ups_source_check
      CHECK (source IS NULL OR source IN ('customer_words', 'staff_words')) NOT VALID;
    ALTER TABLE follow_ups VALIDATE CONSTRAINT follow_ups_source_check;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'follow_ups_source_quote_len') THEN
    ALTER TABLE follow_ups ADD CONSTRAINT follow_ups_source_quote_len
      CHECK (source_quote IS NULL OR char_length(source_quote) <= 300) NOT VALID;
    ALTER TABLE follow_ups VALIDATE CONSTRAINT follow_ups_source_quote_len;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'follow_ups_source_pair') THEN
    ALTER TABLE follow_ups ADD CONSTRAINT follow_ups_source_pair
      CHECK (source_message_id IS NULL OR source IS NOT NULL) NOT VALID;
    ALTER TABLE follow_ups VALIDATE CONSTRAINT follow_ups_source_pair;
  END IF;
END $$;

-- One follow-up per message and source.
CREATE UNIQUE INDEX IF NOT EXISTS follow_ups_source_message_uniq
  ON follow_ups (account_id, source_message_id, source)
  WHERE source_message_id IS NOT NULL;

-- The reminder sweep: pending follow-ups by time, per account.
-- (follow_ups_account_status_due_idx from migration 145 already covers
-- account_id, status, due_at; nothing more is needed for it.)
