-- 242: Lead AI step 2 - the explainable 0-100 lead score, stored so the
-- leads list can sort by it and show which way it moved this week.
--
-- The score itself is plain arithmetic in src/lib/leads/lead-points.ts and
-- is always recomputed live on the lead page; these columns are a cache the
-- Lead AI sweep refreshes (written and read with plain SQL, so a server
-- that has not run this migration keeps working, just without the column).
--
--   score_points    today's score, 0-100 (null = never scored / closed)
--   score_reasons   [{points, text}] behind it
--   score_at        when it was computed
--   score_history   [{d: 'YYYY-MM-DD', p: 0-100}] one entry per business
--                   day, newest last, at most 8 - "a week ago" for the arrow
--
-- All nullable, no default: adding them rewrites nothing. Safe to run twice.

ALTER TABLE leads ADD COLUMN IF NOT EXISTS score_points smallint;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS score_reasons jsonb;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS score_at timestamptz;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS score_history jsonb;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_score_points_range') THEN
    ALTER TABLE leads ADD CONSTRAINT leads_score_points_range
      CHECK (score_points IS NULL OR score_points BETWEEN 0 AND 100) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_score_reasons_array') THEN
    ALTER TABLE leads ADD CONSTRAINT leads_score_reasons_array
      CHECK (score_reasons IS NULL OR (jsonb_typeof(score_reasons) = 'array' AND jsonb_array_length(score_reasons) <= 20)) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_score_history_array') THEN
    ALTER TABLE leads ADD CONSTRAINT leads_score_history_array
      CHECK (score_history IS NULL OR (jsonb_typeof(score_history) = 'array' AND jsonb_array_length(score_history) <= 8)) NOT VALID;
  END IF;
END $$;

-- The columns are new and empty, so validating reads nothing heavy.
ALTER TABLE leads VALIDATE CONSTRAINT leads_score_points_range;
ALTER TABLE leads VALIDATE CONSTRAINT leads_score_reasons_array;
ALTER TABLE leads VALIDATE CONSTRAINT leads_score_history_array;

-- "Best leads first" within one account; only scored rows are indexed.
CREATE INDEX IF NOT EXISTS leads_account_score_points
  ON leads (account_id, score_points DESC)
  WHERE score_points IS NOT NULL;
