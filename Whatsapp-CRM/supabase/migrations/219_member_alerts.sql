-- 219: every member gets their own alerts (Telegram + the in-app bell).
--
-- Each team member links their OWN Telegram from Settings -> Members and gets
-- the alerts for their own leads there. Every alert is also always stored and
-- shown in the bell on the dashboard, so nothing depends on Telegram.
--
-- member_telegram_links: one row per member (UNIQUE account + user). The link
-- starts with a one-time code (stored hashed, 15 minutes) that the member
-- sends to the account's Telegram bot; the bot then fills in the Telegram
-- user and chat. One Telegram account can be linked to only one member of a
-- workspace (partial unique index). The member's own choices live on the same
-- row: kinds is a map of alert kind -> false for the kinds switched off (an
-- empty map = everything on), quiet_outside_hours holds non-urgent alerts back
-- outside the member's working hours. last_error says in plain words why the
-- last Telegram send failed ("You blocked the bot ...").
--
-- member_notifications: the stored alerts. UNIQUE (account, user, dedupe_key)
-- so the same event never stores or sends twice. telegram_status says what
-- happened on Telegram: sent | not_linked | muted | failed | skipped. link is
-- a relative app path only. lead_id is ON DELETE SET NULL (the alert stays
-- readable when a lead is deleted). Kept 90 days; the daily purge deletes with
-- a WHERE on created_at only.
--
-- user_id is ON DELETE RESTRICT on both tables (migration 132's rule): a
-- removed member is switched off, never deleted, so their alerts are never
-- lost with them. account_id is ON DELETE CASCADE.
--
-- Nothing is dropped, deleted or rewritten. Safe to run twice: every
-- statement is IF NOT EXISTS or inside a guarded DO block.

CREATE TABLE IF NOT EXISTS member_telegram_links (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id             uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  telegram_user_id    text,
  telegram_chat_id    text,
  telegram_name       text,
  code_hash           text,
  code_expires_at     timestamptz,
  verified_at         timestamptz,
  last_failed_at      timestamptz,
  last_error          text,
  kinds               jsonb NOT NULL DEFAULT '{}'::jsonb,
  quiet_outside_hours boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS member_telegram_links_member
  ON member_telegram_links (account_id, user_id);

CREATE INDEX IF NOT EXISTS member_telegram_links_code
  ON member_telegram_links (code_hash)
  WHERE code_hash IS NOT NULL;

-- One Telegram account, one member (per workspace).
CREATE UNIQUE INDEX IF NOT EXISTS member_telegram_links_telegram
  ON member_telegram_links (account_id, telegram_user_id)
  WHERE telegram_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS member_notifications (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  kind            text NOT NULL,
  title           text NOT NULL,
  body            text NOT NULL DEFAULT '',
  link            text,
  lead_id         uuid REFERENCES leads(id) ON DELETE SET NULL,
  conversation_id uuid,
  urgent          boolean NOT NULL DEFAULT false,
  read_at         timestamptz,
  telegram_status text NOT NULL DEFAULT 'skipped',
  dedupe_key      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'member_notifications_kind_check') THEN
    ALTER TABLE member_notifications
      ADD CONSTRAINT member_notifications_kind_check
      CHECK (kind IN ('lead_assigned','customer_wants_person','callback_booked','callback_cancelled','callback_moved','lead_ai_decision','reminder','system'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'member_notifications_telegram_status_check') THEN
    ALTER TABLE member_notifications
      ADD CONSTRAINT member_notifications_telegram_status_check
      CHECK (telegram_status IN ('sent','not_linked','muted','failed','skipped'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'member_notifications_link_check') THEN
    ALTER TABLE member_notifications
      ADD CONSTRAINT member_notifications_link_check
      CHECK (link IS NULL OR (left(link, 1) = '/' AND left(link, 2) <> '//'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS member_notifications_dedupe
  ON member_notifications (account_id, user_id, dedupe_key);

CREATE INDEX IF NOT EXISTS member_notifications_inbox
  ON member_notifications (account_id, user_id, read_at, created_at DESC);

CREATE INDEX IF NOT EXISTS member_notifications_created
  ON member_notifications (created_at);
