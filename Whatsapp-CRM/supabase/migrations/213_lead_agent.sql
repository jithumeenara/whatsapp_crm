-- 213: Lead AI agent — per-workspace switch and a log of everything it does.
--
-- lead_agent_settings: one row per workspace. mode is off (default),
-- suggest, assist or autopilot. A workspace with no row is off.
--
-- lead_agent_actions: one row per thing the agent proposed or did to a lead
-- (qualify, assign, follow-up, nudge, note, draft message, sent message,
-- next-best-action, daily brief). dedupe_key is
-- "<lead id or ->:<action>:<business day>" and is UNIQUE per workspace, so a
-- restart or a second server can never act twice on the same lead and day.
--
-- leads.lead_agent_checked_at: when the agent last looked at a lead, so each
-- sweep takes the least recently checked leads first instead of the same
-- oldest ones forever. Written with raw SQL, never through Prisma's
-- @updatedAt, so a check does not make a stale lead look worked.
--
-- lead_agent_actions.lead_id is ON DELETE SET NULL: deleting a lead must not
-- delete the record of what was sent to its customer.
--
-- Nothing is deleted or rewritten. Safe to run twice: every statement is
-- guarded with IF NOT EXISTS. Users are referenced ON DELETE RESTRICT, so
-- removing a person never removes this history (they are switched off
-- instead).

CREATE TABLE IF NOT EXISTS lead_agent_settings (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     uuid NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  mode           text NOT NULL DEFAULT 'off',
  daily_send_cap integer NOT NULL DEFAULT 50,
  -- Approved template used for follow-ups outside the 24-hour window (at most one {{1}} = first name).
  follow_up_template text,
  follow_up_template_language text,
  updated_by     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lead_agent_actions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  lead_id     uuid REFERENCES leads(id) ON DELETE SET NULL,
  action      text NOT NULL,
  status      text NOT NULL DEFAULT 'suggested',
  reason      text NOT NULL DEFAULT '',
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  day_key     text NOT NULL,
  dedupe_key  text NOT NULL,
  decided_by  uuid,
  decided_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_actions_status_check') THEN
    ALTER TABLE lead_agent_actions
      ADD CONSTRAINT lead_agent_actions_status_check
      CHECK (status IN ('suggested','done','draft','approved','rejected','sent','skipped'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_settings_mode_check') THEN
    ALTER TABLE lead_agent_settings
      ADD CONSTRAINT lead_agent_settings_mode_check
      CHECK (mode IN ('off','suggest','assist','autopilot'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_settings_updated_by_fk') THEN
    ALTER TABLE lead_agent_settings
      ADD CONSTRAINT lead_agent_settings_updated_by_fk
      FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_actions_decided_by_fk') THEN
    ALTER TABLE lead_agent_actions
      ADD CONSTRAINT lead_agent_actions_decided_by_fk
      FOREIGN KEY (decided_by) REFERENCES users(id) ON DELETE RESTRICT;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS lead_agent_actions_dedupe
  ON lead_agent_actions (account_id, dedupe_key);
CREATE INDEX IF NOT EXISTS lead_agent_actions_lead
  ON lead_agent_actions (account_id, lead_id, created_at DESC);
CREATE INDEX IF NOT EXISTS lead_agent_actions_status
  ON lead_agent_actions (account_id, status, created_at DESC);

ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_agent_checked_at timestamptz;
CREATE INDEX IF NOT EXISTS leads_lead_agent_checked
  ON leads (account_id, lead_agent_checked_at NULLS FIRST);
