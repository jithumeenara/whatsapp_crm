-- 229: What the assistant already knows about each conversation
-- (conversation-intelligence plan, S2).
--
-- The assistant re-read the last few messages every turn and so asked again
-- for things the customer had already said (their name, the date they want,
-- who it is for). After each reply a small model writes down what is known
-- — what they want, facts they gave with their own words as evidence,
-- questions already asked, items already shown — and the next reply is told
-- "already known, never ask again". The facts are checked in code against
-- the customer's own messages before they are kept.
--
-- conversation_memory: one row per conversation, account-scoped, removed
-- with the conversation or the account. Read and written with plain SQL
-- (src/lib/ai/conversation-memory-store.ts), so a server without this
-- migration simply has no memory.
--
-- ai_configs.memory_settings: {"mode": "off" | "observe" | "act"}. Off by
-- default. "observe" records memory for staff to check without changing a
-- reply; "act" also gives it to the assistant.
--
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS conversation_memory (
  conversation_id UUID PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  account_id      UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  memory          JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- The newest message the memory has read, so an update never goes back
  -- in time when two replies finish out of order.
  last_message_at TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'conversation_memory_is_object') THEN
    ALTER TABLE conversation_memory
      ADD CONSTRAINT conversation_memory_is_object CHECK (jsonb_typeof(memory) = 'object');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'conversation_memory_size') THEN
    ALTER TABLE conversation_memory
      ADD CONSTRAINT conversation_memory_size CHECK (octet_length(memory::text) <= 20000);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS conversation_memory_account_idx
  ON conversation_memory (account_id, updated_at DESC);

ALTER TABLE ai_configs ADD COLUMN IF NOT EXISTS memory_settings JSONB;
