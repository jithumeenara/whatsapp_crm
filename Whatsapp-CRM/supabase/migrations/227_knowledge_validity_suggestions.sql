-- Dates found inside knowledge entries, waiting for the owner to look at them.
--
-- An old entry such as "Offer valid till 31 March 2027" has no end date set
-- on the entry itself, so the assistant keeps quoting it after the offer is
-- over. A daily scan (src/lib/ai/knowledge-insights/validity-scan.ts) reads
-- the text of entries with no end date and writes down the end dates it finds,
-- with the sentence they came from. Nothing is ever applied by itself: the
-- owner sees the list (AI quality page) and presses "Use this date" or
-- "Dismiss". Accepting sets ai_knowledge_items.effective_until, and only while
-- it is still empty.
--
-- One row per (entry, text it was read from, date). content_hash is a hash of
-- the scanned text, kept for information. The scan itself skips any date that
-- already has a row for the entry, so a dismissed date stays dismissed even
-- after the text is edited or a website entry is re-synced.
--
-- Account and entry links cascade (the workspace's own data). decided_by is
-- ON DELETE RESTRICT like every link to users (migration 132): removing a
-- member switches them off, it never deletes anything.
--
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS knowledge_validity_suggestions (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  item_id         UUID        NOT NULL REFERENCES ai_knowledge_items(id) ON DELETE CASCADE,
  suggested_until TIMESTAMPTZ NOT NULL,
  evidence        TEXT        NOT NULL,
  content_hash    TEXT        NOT NULL,
  status          TEXT        NOT NULL DEFAULT 'pending',
  decided_by      UUID        REFERENCES users(id) ON DELETE RESTRICT,
  decided_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'knowledge_validity_suggestions_evidence_len') THEN
    ALTER TABLE knowledge_validity_suggestions
      ADD CONSTRAINT knowledge_validity_suggestions_evidence_len CHECK (length(evidence) <= 300);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'knowledge_validity_suggestions_status_check') THEN
    ALTER TABLE knowledge_validity_suggestions
      ADD CONSTRAINT knowledge_validity_suggestions_status_check CHECK (status IN ('pending', 'accepted', 'dismissed'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS knowledge_validity_suggestions_uniq
  ON knowledge_validity_suggestions (item_id, content_hash, suggested_until);

CREATE INDEX IF NOT EXISTS knowledge_validity_suggestions_account_status_idx
  ON knowledge_validity_suggestions (account_id, status);

-- When the scan last read an entry. The scan reads at most 500 entries a run,
-- the ones never read or edited since (validity_scanned_at < updated_at) first,
-- so a knowledge base with more than 500 entries is covered over several runs.
-- Only the scan writes this column; it is set to the moment the scan began, so an
-- entry edited during the scan is read again next time. ai_knowledge_items has no
-- trigger that touches updated_at, so setting this never makes an entry look edited.
-- A date that already has a row (pending, accepted or dismissed) for an entry is
-- never suggested again, whatever the text hash; content_hash is for information.
ALTER TABLE ai_knowledge_items ADD COLUMN IF NOT EXISTS validity_scanned_at timestamptz;
