-- 218: Lead AI "ask the owner when stuck" (decisions).
--
-- The Lead AI agent asks an owner/admin a short question when it is unsure:
-- should this new chat become a lead (make_lead), who should take this lead
-- (assign), or how should the AI answer a question it cannot (unknown_answer).
-- The answer comes from Telegram, WhatsApp or the app. If nobody answers the
-- ask escalates to supervisors, and after a while a SAFE default is applied
-- (not a lead / leave in the pool / a follow-up for the owner, never a
-- message to the customer).
--
-- lead_agent_decisions: one row per question. Only one decision per
-- (account, dedupe_key), so a restart or a second server cannot ask twice.
-- An answer is claimed with a conditional UPDATE on status, so exactly one
-- answer wins. lead_id is ON DELETE SET NULL (the question and its answer
-- stay on record when a lead is deleted). decided_by is a user and is
-- ON DELETE RESTRICT: removing a person never removes this history (they are
-- switched off instead). reply_ref holds the message ids the question was
-- sent as, so a typed reply can be matched to its question.
--
-- lead_agent_settings: the switches and timings for the feature. Everything
-- starts OFF (decisions_enabled false).
--
-- Nothing is deleted or rewritten. Safe to run twice: every statement is
-- guarded with IF NOT EXISTS / guarded DO blocks. Needs 213 (lead agent).

CREATE TABLE IF NOT EXISTS lead_agent_decisions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  lead_id         uuid REFERENCES leads(id) ON DELETE SET NULL,
  conversation_id uuid,
  contact_id      uuid,
  kind            text NOT NULL,
  status          text NOT NULL DEFAULT 'pending',
  level           text NOT NULL DEFAULT 'owner',
  urgent          boolean NOT NULL DEFAULT false,
  question        jsonb NOT NULL DEFAULT '{}'::jsonb,
  recommendation  jsonb,
  answer          jsonb,
  decided_by      uuid,
  decided_via     text,
  decided_at      timestamptz,
  snooze_until    timestamptz,
  escalate_at     timestamptz,
  default_at      timestamptz,
  notified_at     timestamptz,
  batch_sent_at   timestamptz,
  reply_ref       jsonb,
  dedupe_key      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_decisions_kind_check') THEN
    ALTER TABLE lead_agent_decisions
      ADD CONSTRAINT lead_agent_decisions_kind_check
      CHECK (kind IN ('make_lead','assign','unknown_answer'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_decisions_status_check') THEN
    ALTER TABLE lead_agent_decisions
      ADD CONSTRAINT lead_agent_decisions_status_check
      CHECK (status IN ('pending','snoozed','answered','defaulted','expired','cancelled'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_decisions_level_check') THEN
    ALTER TABLE lead_agent_decisions
      ADD CONSTRAINT lead_agent_decisions_level_check
      CHECK (level IN ('owner','supervisor'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_decisions_via_check') THEN
    ALTER TABLE lead_agent_decisions
      ADD CONSTRAINT lead_agent_decisions_via_check
      CHECK (decided_via IS NULL OR decided_via IN ('telegram','whatsapp','app','default'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_decisions_decided_by_fk') THEN
    ALTER TABLE lead_agent_decisions
      ADD CONSTRAINT lead_agent_decisions_decided_by_fk
      FOREIGN KEY (decided_by) REFERENCES users(id) ON DELETE RESTRICT;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS lead_agent_decisions_dedupe
  ON lead_agent_decisions (account_id, dedupe_key);
CREATE INDEX IF NOT EXISTS lead_agent_decisions_escalate
  ON lead_agent_decisions (account_id, status, escalate_at);
CREATE INDEX IF NOT EXISTS lead_agent_decisions_default
  ON lead_agent_decisions (account_id, status, default_at);
CREATE INDEX IF NOT EXISTS lead_agent_decisions_lead
  ON lead_agent_decisions (account_id, lead_id, kind);

-- Switches and timings (all off / sensible by default).
ALTER TABLE lead_agent_settings ADD COLUMN IF NOT EXISTS decisions_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE lead_agent_settings ADD COLUMN IF NOT EXISTS ask_new_chat_leads text NOT NULL DEFAULT 'off';
ALTER TABLE lead_agent_settings ADD COLUMN IF NOT EXISTS ask_assign_when_unsure boolean NOT NULL DEFAULT true;
ALTER TABLE lead_agent_settings ADD COLUMN IF NOT EXISTS ask_unknown_answers boolean NOT NULL DEFAULT true;
ALTER TABLE lead_agent_settings ADD COLUMN IF NOT EXISTS escalate_after_minutes integer NOT NULL DEFAULT 15;
ALTER TABLE lead_agent_settings ADD COLUMN IF NOT EXISTS default_after_minutes integer NOT NULL DEFAULT 120;
ALTER TABLE lead_agent_settings ADD COLUMN IF NOT EXISTS batch_minutes integer NOT NULL DEFAULT 30;
ALTER TABLE lead_agent_settings ADD COLUMN IF NOT EXISTS handover_customer_message boolean NOT NULL DEFAULT true;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_settings_ask_new_chat_check') THEN
    ALTER TABLE lead_agent_settings
      ADD CONSTRAINT lead_agent_settings_ask_new_chat_check
      CHECK (ask_new_chat_leads IN ('off','ask','auto_confident'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_settings_escalate_check') THEN
    ALTER TABLE lead_agent_settings
      ADD CONSTRAINT lead_agent_settings_escalate_check
      CHECK (escalate_after_minutes BETWEEN 5 AND 240);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_settings_default_after_check') THEN
    ALTER TABLE lead_agent_settings
      ADD CONSTRAINT lead_agent_settings_default_after_check
      CHECK (default_after_minutes BETWEEN 15 AND 1440);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_settings_batch_check') THEN
    ALTER TABLE lead_agent_settings
      ADD CONSTRAINT lead_agent_settings_batch_check
      CHECK (batch_minutes BETWEEN 0 AND 240);
  END IF;
END $$;
