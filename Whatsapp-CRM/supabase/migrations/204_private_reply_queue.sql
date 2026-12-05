-- Viral-reel guard. Meta allows at most 750 private replies (comment → DM)
-- per hour per Instagram account / Facebook Page. When a post goes viral,
-- automatic private replies from comment rules and automations wait in
-- this queue and are sent inside an hourly budget, most valuable first
-- (questions and price / registration intent, then other text, emoji-only
-- last). Staff see the queue and can cancel or send an item now.
--
--  - private_reply_queue: one row per waiting private reply. Only one
--    queued row per comment (partial unique index).
--  - private_reply_usage: replies sent per workspace + channel + clock hour
--    (UTC hour start). Taken with a conditional upsert, so two senders can
--    never go over the cap together.
--  - comment_settings.hourly_cap: our own cap, a safety margin under 750.
--  - comment_settings.spike_public_reply: short public reply ("Check your
--    DM 📩") used only while a spike lasts; NULL = off.
--
-- Links to users are ON DELETE RESTRICT (migration 132). Safe to run twice.

CREATE TABLE IF NOT EXISTS private_reply_queue (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  channel     TEXT        NOT NULL,
  -- social_comments.id (not Meta's id). No FK: the comment row may be
  -- replaced by a re-import and the queue must not block that.
  comment_id  UUID        NOT NULL,
  text        TEXT        NOT NULL,
  -- Whose automation / rule is sending it (recorded as the sender).
  user_id     UUID        NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  priority    INTEGER     NOT NULL DEFAULT 2,
  status      TEXT        NOT NULL DEFAULT 'queued',
  attempts    INTEGER     NOT NULL DEFAULT 0,
  last_error  TEXT,
  -- Set while one drain run is sending this row; a stale claim is free again.
  claimed_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at     TIMESTAMPTZ
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'private_reply_queue_channel_check') THEN
    ALTER TABLE private_reply_queue ADD CONSTRAINT private_reply_queue_channel_check CHECK (channel IN ('instagram', 'facebook'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'private_reply_queue_status_check') THEN
    ALTER TABLE private_reply_queue ADD CONSTRAINT private_reply_queue_status_check CHECK (status IN ('queued', 'sent', 'failed', 'expired', 'cancelled'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'private_reply_queue_priority_check') THEN
    ALTER TABLE private_reply_queue ADD CONSTRAINT private_reply_queue_priority_check CHECK (priority BETWEEN 0 AND 9);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'private_reply_queue_attempts_check') THEN
    ALTER TABLE private_reply_queue ADD CONSTRAINT private_reply_queue_attempts_check CHECK (attempts >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'private_reply_queue_last_error_check') THEN
    ALTER TABLE private_reply_queue ADD CONSTRAINT private_reply_queue_last_error_check CHECK (last_error IS NULL OR char_length(last_error) <= 400);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'private_reply_queue_text_check') THEN
    ALTER TABLE private_reply_queue ADD CONSTRAINT private_reply_queue_text_check CHECK (char_length(text) BETWEEN 1 AND 2000);
  END IF;
END $$;

-- One queued reply per comment.
CREATE UNIQUE INDEX IF NOT EXISTS private_reply_queue_one_queued
  ON private_reply_queue (comment_id) WHERE status = 'queued';
-- Draining: next item per workspace, best first, oldest first.
CREATE INDEX IF NOT EXISTS private_reply_queue_drain_idx
  ON private_reply_queue (account_id, status, priority DESC, created_at);
-- Expiry and "which workspaces have work": queued rows only.
CREATE INDEX IF NOT EXISTS private_reply_queue_queued_idx
  ON private_reply_queue (created_at) WHERE status = 'queued';

CREATE TABLE IF NOT EXISTS private_reply_usage (
  account_id  UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  channel     TEXT        NOT NULL,
  hour_start  TIMESTAMPTZ NOT NULL,
  sent        INTEGER     NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, channel, hour_start)
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'private_reply_usage_channel_check') THEN
    ALTER TABLE private_reply_usage ADD CONSTRAINT private_reply_usage_channel_check CHECK (channel IN ('instagram', 'facebook'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'private_reply_usage_sent_check') THEN
    ALTER TABLE private_reply_usage ADD CONSTRAINT private_reply_usage_sent_check CHECK (sent >= 0);
  END IF;
END $$;

-- Settings (comment_settings comes from migration 184).
DO $$
BEGIN
  IF to_regclass('public.comment_settings') IS NOT NULL THEN
    ALTER TABLE comment_settings ADD COLUMN IF NOT EXISTS hourly_cap INTEGER NOT NULL DEFAULT 700;
    ALTER TABLE comment_settings ADD COLUMN IF NOT EXISTS spike_public_reply TEXT;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comment_settings_hourly_cap_check') THEN
      ALTER TABLE comment_settings ADD CONSTRAINT comment_settings_hourly_cap_check CHECK (hourly_cap BETWEEN 50 AND 750);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comment_settings_spike_public_reply_check') THEN
      ALTER TABLE comment_settings ADD CONSTRAINT comment_settings_spike_public_reply_check CHECK (spike_public_reply IS NULL OR char_length(spike_public_reply) BETWEEN 1 AND 300);
    END IF;
  END IF;
END $$;
