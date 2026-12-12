-- 221: say where a knowledge suggestion came from.
--
-- knowledge_qa_suggestions rows were all drafted by the AI from a chat staff
-- answered. Since the Lead AI owner reply offers "Send + save to knowledge",
-- some rows are the owner's own typed answer. The review list must show the
-- difference, and approving an owner's answer is recorded with that source.
--   source  'chat'          drafted by the AI from a resolved chat (default)
--           'owner_answer'  typed by an owner/admin to a Lead AI question
-- Existing rows keep 'chat'. Safe to run twice.

ALTER TABLE knowledge_qa_suggestions ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'chat';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'knowledge_qa_suggestions_source_check') THEN
    ALTER TABLE knowledge_qa_suggestions
      ADD CONSTRAINT knowledge_qa_suggestions_source_check CHECK (source IN ('chat', 'owner_answer'));
  END IF;
END $$;
