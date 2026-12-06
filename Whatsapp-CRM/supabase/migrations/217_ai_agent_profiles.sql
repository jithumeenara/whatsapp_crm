-- 217: Instructions and alerts for every AI agent (three-layer instructions).
--
-- Layer 1 (limits, opt-out, working hours, never invent a price or date) lives
-- in code and is not stored here. Layer 3 is the Knowledge Base. This is
-- layer 2: what each business tells an agent about itself, shared by all AI
-- agents and keyed by agent_key ('lead' now; others are added later by
-- widening the agent_key check below).
--
-- ai_agent_profiles: one row per workspace and agent. Free text, plus short
-- lists (qualification questions, what counts as a hot lead, products to
-- push, phrases never to say). Per-agent alerts live here too: alerts_enabled
-- (off by default), alert_channels (telegram, whatsapp) and alert_on
-- (stuck, needs_advice, error).
--
-- ai_agent_profile_versions: a snapshot of the training fields for every
-- change, so an owner can go back. A restore writes a NEW version; nothing
-- is ever deleted.
--
-- ai_agent_alerts: one row per alert sent, UNIQUE per workspace on a
-- "<agent>:<kind>:<lead or ->:<business day>" key, so a sweep that keeps
-- finding the same stuck lead cannot message the team again that day.
--
-- Users are referenced ON DELETE RESTRICT, so removing a person never
-- removes this history (they are switched off instead). Accounts cascade.
-- To add an agent later, replace ai_agent_profiles_agent_key_check (and the
-- one on the versions table) with a wider list in a new migration.
--
-- Nothing is deleted or rewritten. Safe to run twice: every statement is
-- guarded with IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS ai_agent_profiles (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id              uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  agent_key               text NOT NULL,
  industry                text NOT NULL DEFAULT '',
  tone                    text NOT NULL DEFAULT 'friendly',
  reply_language          text NOT NULL DEFAULT 'auto',
  instructions            text NOT NULL DEFAULT '',
  qualification_questions jsonb NOT NULL DEFAULT '[]'::jsonb,
  hot_rules               jsonb NOT NULL DEFAULT '[]'::jsonb,
  focus_products          jsonb NOT NULL DEFAULT '[]'::jsonb,
  never_say               jsonb NOT NULL DEFAULT '[]'::jsonb,
  alerts_enabled          boolean NOT NULL DEFAULT false,
  alert_channels          jsonb NOT NULL DEFAULT '["telegram","whatsapp"]'::jsonb,
  alert_on                jsonb NOT NULL DEFAULT '["stuck","needs_advice","error"]'::jsonb,
  version                 integer NOT NULL DEFAULT 0,
  updated_by              uuid,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ai_agent_profile_versions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  agent_key   text NOT NULL,
  version     integer NOT NULL,
  snapshot    jsonb NOT NULL,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ai_agent_alerts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  agent_key   text NOT NULL,
  kind        text NOT NULL,
  dedupe_key  text NOT NULL,
  delivered   integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_agent_profiles_agent_key_check') THEN
    ALTER TABLE ai_agent_profiles
      ADD CONSTRAINT ai_agent_profiles_agent_key_check CHECK (agent_key IN ('lead'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_agent_profile_versions_agent_key_check') THEN
    ALTER TABLE ai_agent_profile_versions
      ADD CONSTRAINT ai_agent_profile_versions_agent_key_check CHECK (agent_key IN ('lead'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_agent_profiles_tone_check') THEN
    ALTER TABLE ai_agent_profiles
      ADD CONSTRAINT ai_agent_profiles_tone_check CHECK (tone IN ('friendly','formal','professional','casual'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_agent_profiles_instructions_len_check') THEN
    ALTER TABLE ai_agent_profiles
      ADD CONSTRAINT ai_agent_profiles_instructions_len_check CHECK (char_length(instructions) <= 3000);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_agent_profiles_lists_check') THEN
    ALTER TABLE ai_agent_profiles
      ADD CONSTRAINT ai_agent_profiles_lists_check CHECK (
        jsonb_typeof(qualification_questions) = 'array'
        AND jsonb_typeof(hot_rules) = 'array'
        AND jsonb_typeof(focus_products) = 'array'
        AND jsonb_typeof(never_say) = 'array'
        AND jsonb_typeof(alert_channels) = 'array'
        AND jsonb_typeof(alert_on) = 'array'
      );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_agent_profiles_updated_by_fk') THEN
    ALTER TABLE ai_agent_profiles
      ADD CONSTRAINT ai_agent_profiles_updated_by_fk
      FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_agent_profile_versions_created_by_fk') THEN
    ALTER TABLE ai_agent_profile_versions
      ADD CONSTRAINT ai_agent_profile_versions_created_by_fk
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS ai_agent_profiles_account_agent
  ON ai_agent_profiles (account_id, agent_key);
CREATE UNIQUE INDEX IF NOT EXISTS ai_agent_profile_versions_account_agent_version
  ON ai_agent_profile_versions (account_id, agent_key, version);
CREATE UNIQUE INDEX IF NOT EXISTS ai_agent_alerts_dedupe
  ON ai_agent_alerts (account_id, dedupe_key);
CREATE INDEX IF NOT EXISTS ai_agent_alerts_recent
  ON ai_agent_alerts (account_id, agent_key, created_at DESC);

-- Who gets new leads from the Lead AI agent. Its own setting, so editing an
-- automation never changes the agent. round_robin / least_busy: the team takes
-- turns or the least busy takes it; specific: assign_user_id (an active member
-- of the workspace, checked in code); pool: the agent leaves new leads
-- unassigned. The person is referenced ON DELETE RESTRICT, like every other
-- link to users. Nothing is deleted or rewritten.
ALTER TABLE lead_agent_settings
  ADD COLUMN IF NOT EXISTS assign_method text NOT NULL DEFAULT 'round_robin';
ALTER TABLE lead_agent_settings
  ADD COLUMN IF NOT EXISTS assign_user_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_settings_assign_method_check') THEN
    ALTER TABLE lead_agent_settings
      ADD CONSTRAINT lead_agent_settings_assign_method_check
      CHECK (assign_method IN ('round_robin','least_busy','specific','pool'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_settings_assign_user_fk') THEN
    ALTER TABLE lead_agent_settings
      ADD CONSTRAINT lead_agent_settings_assign_user_fk
      FOREIGN KEY (assign_user_id) REFERENCES users(id) ON DELETE RESTRICT;
  END IF;
END $$;
