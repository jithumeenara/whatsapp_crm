-- 253: Lead AI 1b extra - learn the owner's answers, then decide alone (with the owner's OK)
--
-- When the owner (or an admin) took the Lead AI agent's own suggestion the
-- last 10 times for one kind of question ("who should take this lead?",
-- "is this chat a lead?", "big lead writing now: who calls?"), the agent asks
-- once: "Shall I decide these myself from now on?". Only after a Yes does it
-- answer that kind itself, always with its own suggestion, and it tells the
-- owner each time with an Undo button. One Undo stops it at once and it asks
-- again from then on. The owner can also stop it in Settings.
--
-- 1. lead_agent_auto_rules: one row per workspace and kind of question.
--      status  asked    = the owner was asked and has not answered yet
--              on       = the agent decides this kind itself
--              declined = the owner said No (or did not answer)
--              stopped  = turned off again (Undo, Stop in Settings)
--      changed_by / changed_at = who made the last change, and when. The
--      agent acts in the name of the person who said Yes; a link to users
--      is ON DELETE RESTRICT (migration 132 rule).
-- 2. Two new decision kinds: 'auto_rule' (the "shall I decide?" question)
--    and 'auto_done' (the "I decided this, Undo?" notice). The CHECK keeps
--    its name and every value it allowed before (migration 252), so 218,
--    245, 251 and 252 run again afterwards leave it alone.
-- 3. decided_via may be 'auto' (answered by the agent itself). The CHECK
--    keeps its name and its old values; 218 run again leaves it alone.
--
-- No row is changed or removed. Each drop and add runs in one transaction,
-- so no other session sees a column unchecked.
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS lead_agent_auto_rules (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  grp         text NOT NULL,
  status      text NOT NULL DEFAULT 'asked',
  changed_by  uuid,
  changed_at  timestamptz NOT NULL DEFAULT now(),
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS lead_agent_auto_rules_account_grp ON lead_agent_auto_rules (account_id, grp);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_auto_rules_grp_check') THEN
    ALTER TABLE lead_agent_auto_rules
      ADD CONSTRAINT lead_agent_auto_rules_grp_check CHECK (grp IN ('assign', 'make_lead', 'big_lead'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_auto_rules_status_check') THEN
    ALTER TABLE lead_agent_auto_rules
      ADD CONSTRAINT lead_agent_auto_rules_status_check CHECK (status IN ('asked', 'on', 'declined', 'stopped'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_auto_rules_note_check') THEN
    ALTER TABLE lead_agent_auto_rules
      ADD CONSTRAINT lead_agent_auto_rules_note_check CHECK (note IS NULL OR char_length(note) <= 200);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_auto_rules_changed_by_fk') THEN
    ALTER TABLE lead_agent_auto_rules
      ADD CONSTRAINT lead_agent_auto_rules_changed_by_fk FOREIGN KEY (changed_by) REFERENCES users(id) ON DELETE RESTRICT;
  END IF;
END $$;

DO $$
DECLARE
  def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def
  FROM pg_constraint
  WHERE conrelid = 'lead_agent_decisions'::regclass
    AND conname = 'lead_agent_decisions_kind_check';

  IF def IS NULL OR position('auto_done' IN def) = 0 THEN
    IF def IS NOT NULL THEN
      ALTER TABLE lead_agent_decisions DROP CONSTRAINT lead_agent_decisions_kind_check;
    END IF;
    ALTER TABLE lead_agent_decisions
      ADD CONSTRAINT lead_agent_decisions_kind_check
      CHECK (kind IN ('make_lead', 'assign', 'unknown_answer', 'stuck_lead', 'merge_contact', 'big_lead', 'auto_rule', 'auto_done'));
  END IF;
END $$;

DO $$
DECLARE
  def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def
  FROM pg_constraint
  WHERE conrelid = 'lead_agent_decisions'::regclass
    AND conname = 'lead_agent_decisions_via_check';

  IF def IS NULL OR position('auto' IN def) = 0 THEN
    IF def IS NOT NULL THEN
      ALTER TABLE lead_agent_decisions DROP CONSTRAINT lead_agent_decisions_via_check;
    END IF;
    ALTER TABLE lead_agent_decisions
      ADD CONSTRAINT lead_agent_decisions_via_check
      CHECK (decided_via IS NULL OR decided_via IN ('telegram', 'whatsapp', 'app', 'default', 'auto'));
  END IF;
END $$;
