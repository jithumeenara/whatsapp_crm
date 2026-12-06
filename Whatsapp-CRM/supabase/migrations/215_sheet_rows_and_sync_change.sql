-- 215: sheet rows kept for exact search, and "what changed" on a sync.
--
-- ai_knowledge_sheet_rows holds the parsed rows of a Google Sheet
-- knowledge entry (headers + rows, capped by the app at 2,000 rows) so the
-- customer assistant can count and look up exactly, the way it does for a
-- Data Store table. One row per entry; removed with the entry.
--
-- ai_knowledge_items.last_change records what the last changing sync did
-- ({ at, summary }), shown on the Training tab.
--
-- Additive only. Safe to run twice (IF NOT EXISTS).

CREATE TABLE IF NOT EXISTS ai_knowledge_sheet_rows (
  knowledge_id uuid PRIMARY KEY REFERENCES ai_knowledge_items(id) ON DELETE CASCADE,
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  headers      jsonb NOT NULL DEFAULT '[]'::jsonb,
  rows         jsonb NOT NULL DEFAULT '[]'::jsonb,
  row_count    integer NOT NULL DEFAULT 0,
  truncated    boolean NOT NULL DEFAULT false,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_knowledge_sheet_rows_account_idx ON ai_knowledge_sheet_rows (account_id);

ALTER TABLE ai_knowledge_items ADD COLUMN IF NOT EXISTS last_change jsonb;
