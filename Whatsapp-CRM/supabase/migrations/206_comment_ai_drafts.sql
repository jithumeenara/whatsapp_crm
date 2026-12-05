-- 206: what the AI comment concierge drafted, and why it was or was not sent.
--
-- A comment rule's "AI reply" action (src/lib/meta/comment-rules.ts) drafts
-- the public reply and/or the private message from the knowledge base
-- (src/lib/meta/comment-concierge.ts). It sends only when the code guard
-- removed nothing (no price, date or time missing from the knowledge) and
-- the knowledge matched well. Each draft is logged here with its sources,
-- what was blocked and the outcome, so a person can see why a comment was
-- left for them. The code keeps working without this table (the insert is
-- caught), it just keeps no log.
--
-- comment_id has no foreign key, like comment_rule_runs: a comment row can
-- be replaced on re-import and the log must not block that.
--
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS comment_ai_drafts (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  comment_id  UUID NOT NULL,
  rule_id     UUID REFERENCES comment_rules(id) ON DELETE SET NULL,
  mode        TEXT NOT NULL CHECK (mode IN ('public', 'private')),
  text        TEXT NOT NULL DEFAULT '' CHECK (char_length(text) <= 8000),
  sources     JSONB NOT NULL DEFAULT '[]'::jsonb,
  blocked     JSONB NOT NULL DEFAULT '[]'::jsonb,
  confidence  REAL NOT NULL DEFAULT 0 CHECK (confidence >= 0 AND confidence <= 1),
  sent        BOOLEAN NOT NULL DEFAULT false,
  -- sent | blocked | low_confidence | no_draft | send_failed
  reason      TEXT NOT NULL DEFAULT '' CHECK (char_length(reason) <= 60),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS comment_ai_drafts_comment_idx ON comment_ai_drafts (account_id, comment_id, created_at DESC);
