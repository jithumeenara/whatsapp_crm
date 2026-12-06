-- 216: Knowledge insights (src/lib/ai/knowledge-insights/*).
--
--  knowledge_qa_suggestions  Q&A drafted from chats where a staff member
--                            answered a customer well. Waits for a person to
--                            approve, edit or dismiss. Personal data is masked
--                            in code before the draft is made.
--  knowledge_answer_feedback "This answer is wrong" flags from the Inbox
--                            Sources panel, with the right answer.
--  knowledge_entry_versions  The last 20 saved contents of a text / Q&A entry
--                            (trimmed in code on every save), for Restore.
--  knowledge_expiry_notices  One row per entry end date already announced, so
--                            the daily "expires soon" notice goes out once.
--
-- Account and entry links are ON DELETE CASCADE (the workspace's own data).
-- User columns are plain ids on purpose: a removed member never deletes or
-- blocks business data (migration 132). Safe to run twice.

CREATE TABLE IF NOT EXISTS knowledge_qa_suggestions (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id UUID        REFERENCES conversations(id) ON DELETE SET NULL,
  question        TEXT        NOT NULL,
  answer          TEXT        NOT NULL,
  -- 'pending' | 'approved' | 'dismissed'
  status          TEXT        NOT NULL DEFAULT 'pending',
  item_id         UUID        REFERENCES ai_knowledge_items(id) ON DELETE SET NULL,
  created_by      UUID,
  decided_by      UUID,
  decided_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'knowledge_qa_suggestions_status_check') THEN
    ALTER TABLE knowledge_qa_suggestions
      ADD CONSTRAINT knowledge_qa_suggestions_status_check CHECK (status IN ('pending', 'approved', 'dismissed'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS knowledge_qa_suggestions_account_status_idx
  ON knowledge_qa_suggestions (account_id, status, created_at DESC);
-- A chat is suggested once, whatever its outcome (dismissed ones stay
-- dismissed instead of coming back on the next search).
CREATE UNIQUE INDEX IF NOT EXISTS knowledge_qa_suggestions_conversation_uq
  ON knowledge_qa_suggestions (account_id, conversation_id) WHERE conversation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS knowledge_answer_feedback (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  message_id      UUID        REFERENCES messages(id) ON DELETE SET NULL,
  conversation_id UUID        REFERENCES conversations(id) ON DELETE SET NULL,
  reported_by     UUID,
  -- What the customer asked and what the AI said (kept so the flag still
  -- reads right if the message is later deleted).
  question        TEXT,
  ai_answer       TEXT,
  correct_answer  TEXT,
  -- 'none' | 'created' | 'updated': what was done with a Q&A entry.
  action          TEXT        NOT NULL DEFAULT 'none',
  item_id         UUID        REFERENCES ai_knowledge_items(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'knowledge_answer_feedback_action_check') THEN
    ALTER TABLE knowledge_answer_feedback
      ADD CONSTRAINT knowledge_answer_feedback_action_check CHECK (action IN ('none', 'created', 'updated'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS knowledge_answer_feedback_account_idx
  ON knowledge_answer_feedback (account_id, created_at DESC);
-- One flag per person per reply: flagging again replaces the first.
CREATE UNIQUE INDEX IF NOT EXISTS knowledge_answer_feedback_message_user_uq
  ON knowledge_answer_feedback (account_id, message_id, reported_by)
  WHERE message_id IS NOT NULL AND reported_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS knowledge_entry_versions (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  item_id    UUID        NOT NULL REFERENCES ai_knowledge_items(id) ON DELETE CASCADE,
  name       TEXT,
  question   TEXT,
  answer     TEXT,
  content    TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS knowledge_entry_versions_item_idx
  ON knowledge_entry_versions (item_id, created_at DESC);

CREATE TABLE IF NOT EXISTS knowledge_expiry_notices (
  item_id         UUID        NOT NULL REFERENCES ai_knowledge_items(id) ON DELETE CASCADE,
  effective_until TIMESTAMPTZ NOT NULL,
  account_id      UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  notified_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, effective_until)
);
