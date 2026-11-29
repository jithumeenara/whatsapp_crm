-- 201: AI handover alerts — what happened to each one, and who gets them on Telegram.
--
-- handoff_alerts: one row per handover alert attempt (src/lib/ai/handoff-alert.ts):
-- how many people it reached and, in plain words, why not when it reached
-- nobody ("no approved template", "Admin Chat is off"). Used to send the
-- alert once per conversation per exchange, and shown in Settings → AI as
-- "Last alert". Holds no customer message text.
--
-- ai_configs.handoff_alert_telegram_members: the Admin Chat members
-- (admin_chat_members ids, linked and verified on Telegram) chosen in
-- Settings → AI to receive handover alerts. Empty = everyone with Alerts
-- ticked in Admin Chat, as before.
--
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS handoff_alerts (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      UUID         NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id UUID         NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  reason          TEXT         NOT NULL CHECK (char_length(reason) <= 60),
  delivered       INTEGER      NOT NULL DEFAULT 0 CHECK (delivered >= 0),
  outcome         TEXT         NOT NULL CHECK (char_length(outcome) <= 400),
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS handoff_alerts_conversation ON handoff_alerts (conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS handoff_alerts_account ON handoff_alerts (account_id, created_at DESC);

ALTER TABLE ai_configs ADD COLUMN IF NOT EXISTS handoff_alert_telegram_members JSONB NOT NULL DEFAULT '[]'::jsonb;
