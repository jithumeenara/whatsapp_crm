-- 207: Telegram numbers that receive AI handover alerts (Settings → AI).
--
-- The owner adds a name and a phone number. That person opens a one-time
-- start link to the business's bot and shares their own contact; only when
-- the number Telegram reports matches the number entered is the row
-- verified. Once any number is verified, Telegram handover alerts go ONLY
-- to verified numbers (src/lib/ai/telegram-alert-numbers.ts).
--
-- The link code is stored hashed. No message text is kept here.
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS telegram_alert_numbers (
  id                UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        UUID         NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name              TEXT         NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  phone             TEXT         NOT NULL CHECK (phone ~ '^[0-9]{8,15}$'),
  code_hash         TEXT,
  code_expires_at   TIMESTAMPTZ,
  telegram_user_id  TEXT,
  telegram_chat_id  TEXT,
  verified_at       TIMESTAMPTZ,
  created_by        UUID         REFERENCES users(id) ON DELETE RESTRICT,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS telegram_alert_numbers_account ON telegram_alert_numbers (account_id);
CREATE UNIQUE INDEX IF NOT EXISTS telegram_alert_numbers_account_phone ON telegram_alert_numbers (account_id, phone);
CREATE INDEX IF NOT EXISTS telegram_alert_numbers_pending ON telegram_alert_numbers (account_id, telegram_user_id) WHERE verified_at IS NULL;
