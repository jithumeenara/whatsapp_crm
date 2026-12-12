-- 220: automatic retries for knowledge sources that could not be read.
--
-- A Google Sheet that was un-shared for an hour, or a website that was down
-- overnight, is read again by itself: after 10 minutes, then 1 hour, then
-- 6 hours; after that the entry stays "failed" with the reason in plain
-- words until somebody presses Re-sync now. This table holds, per entry,
-- how many tries have failed and when the next one is due (NULL = the
-- automatic tries are used up). The row is removed when the source reads
-- fine again.
--
-- Its own small table, read with plain SQL, so a server that has not run
-- this migration yet keeps syncing exactly as before.
-- Entry and account links are ON DELETE CASCADE (the workspace's own data).
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS knowledge_sync_retries (
  item_id       UUID        PRIMARY KEY REFERENCES ai_knowledge_items(id) ON DELETE CASCADE,
  account_id    UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  attempts      INTEGER     NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'knowledge_sync_retries_attempts_check'
  ) THEN
    ALTER TABLE knowledge_sync_retries
      ADD CONSTRAINT knowledge_sync_retries_attempts_check CHECK (attempts BETWEEN 0 AND 100);
  END IF;
END $$;

-- "Which failed entries are due?" reads by time.
CREATE INDEX IF NOT EXISTS knowledge_sync_retries_due_idx
  ON knowledge_sync_retries (next_retry_at)
  WHERE next_retry_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS knowledge_sync_retries_account_idx
  ON knowledge_sync_retries (account_id);
