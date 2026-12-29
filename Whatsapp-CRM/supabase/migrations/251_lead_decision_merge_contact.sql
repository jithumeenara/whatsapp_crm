-- 251: Lead AI 1b extra (3) - the owner can be asked "same person? merge?"
--
-- When one customer shows up as two contacts (for example their WhatsApp
-- contact and an Instagram or website contact where they typed the same
-- number), the Lead AI agent asks the owner: Merge them / Not the same
-- person / Later. Nothing merges unless a person presses Merge. That
-- question is a new decision kind, 'merge_contact'; lead_agent_decisions.kind
-- allowed make_lead / assign / unknown_answer / stuck_lead (migration 245).
--
-- Only the CHECK on "kind" changes. Every value it allowed before is still
-- allowed, so no row is touched or lost. The check keeps its name,
-- lead_agent_decisions_kind_check, so migrations 218 and 245 run again
-- afterwards find it and leave it alone. It is replaced only when it does
-- not allow 'merge_contact' yet; the drop and the add run in one
-- transaction, so no other session ever sees the column unchecked.
-- Safe to run twice.

DO $$
DECLARE
  def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def
  FROM pg_constraint
  WHERE conrelid = 'lead_agent_decisions'::regclass
    AND conname = 'lead_agent_decisions_kind_check';

  IF def IS NULL OR position('merge_contact' IN def) = 0 THEN
    IF def IS NOT NULL THEN
      ALTER TABLE lead_agent_decisions DROP CONSTRAINT lead_agent_decisions_kind_check;
    END IF;
    ALTER TABLE lead_agent_decisions
      ADD CONSTRAINT lead_agent_decisions_kind_check
      CHECK (kind IN ('make_lead', 'assign', 'unknown_answer', 'stuck_lead', 'merge_contact'));
  END IF;
END $$;
