-- Comments triage (docs/plans/comments-inbox-plan.md): assignment and the
-- "someone is replying" lock, first-response time for the SLA, the AI read
-- (sentiment / intent / language), ad comments, post picture and counts,
-- labels; moderation rules and their runs (with undo); saved replies;
-- per-workspace comment settings. Safe to run twice. Links to users are
-- ON DELETE RESTRICT (migration 132): removing a member never deletes work.

DO $$
BEGIN
  IF to_regclass('public.social_comments') IS NOT NULL THEN
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS assigned_to        UUID REFERENCES users(id) ON DELETE RESTRICT;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS claimed_by         UUID REFERENCES users(id) ON DELETE RESTRICT;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS claimed_at         TIMESTAMPTZ;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS first_response_at  TIMESTAMPTZ;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS first_response_by  UUID REFERENCES users(id) ON DELETE RESTRICT;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS sentiment          TEXT;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS intent             TEXT;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS lang               TEXT;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS ai_confidence      REAL;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS ai_reason          TEXT;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS ai_corrected_by    UUID REFERENCES users(id) ON DELETE RESTRICT;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS is_ad              BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS ad_id              TEXT;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS from_username      TEXT;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS post_media_url     TEXT;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS post_like_count    INTEGER;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS post_comments_count INTEGER;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS post_fetched_at    TIMESTAMPTZ;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS hidden_by_rule_id  UUID;
    ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS labels             TEXT[] NOT NULL DEFAULT '{}';
    CREATE INDEX IF NOT EXISTS social_comments_assigned_idx ON social_comments (account_id, assigned_to) WHERE assigned_to IS NOT NULL;
    CREATE INDEX IF NOT EXISTS social_comments_post_idx ON social_comments (account_id, post_id);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS comment_settings (
  account_id      UUID PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  -- First-response target in business minutes (working hours only).
  sla_minutes     INTEGER NOT NULL DEFAULT 120,
  -- AI read (sentiment / intent / language) of each new comment. Opt-in.
  ai_read         BOOLEAN NOT NULL DEFAULT false,
  -- Single-key shortcuts (j/k/r/e…) — WCAG 2.1.4 lets people turn them off.
  shortcuts       BOOLEAN NOT NULL DEFAULT true,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS comment_rules (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  enabled     BOOLEAN NOT NULL DEFAULT true,
  -- 'observe': record what it would do, act on nothing (the first week).
  mode        TEXT NOT NULL DEFAULT 'observe' CHECK (mode IN ('observe', 'act')),
  conditions  JSONB NOT NULL DEFAULT '{}'::jsonb,
  actions     JSONB NOT NULL DEFAULT '{}'::jsonb,
  position    INTEGER NOT NULL DEFAULT 0,
  created_by  UUID REFERENCES users(id) ON DELETE RESTRICT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS comment_rules_account_idx ON comment_rules (account_id, position);

CREATE TABLE IF NOT EXISTS comment_rule_runs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  rule_id     UUID NOT NULL REFERENCES comment_rules(id) ON DELETE CASCADE,
  comment_id  UUID NOT NULL,
  action      TEXT NOT NULL,
  observed    BOOLEAN NOT NULL DEFAULT false,
  ok          BOOLEAN NOT NULL DEFAULT true,
  undone_at   TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT comment_rule_runs_once UNIQUE (rule_id, comment_id, action)
);
CREATE INDEX IF NOT EXISTS comment_rule_runs_comment_idx ON comment_rule_runs (account_id, comment_id);

CREATE TABLE IF NOT EXISTS saved_replies (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- NULL: shared by the workspace; otherwise one person's own.
  owner_id    UUID REFERENCES users(id) ON DELETE RESTRICT,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  position    INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS saved_replies_account_idx ON saved_replies (account_id, owner_id, position);
