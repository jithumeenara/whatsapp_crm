-- 252: Lead AI 1b extra (4) - the owner can be asked "big lead writing now: call?"
--
-- When one of the business's biggest leads (Lead AI score 70+ and an open
-- deal in the top 10% of its own deals, or score 85+ when there are no
-- deals to compare with) is writing right now and nobody has called them
-- today, the Lead AI agent asks the owner: Ask <owner> to call / I'll call /
-- Later. Nothing is sent to the customer. That question is a new decision
-- kind, 'big_lead'; lead_agent_decisions.kind allowed make_lead / assign /
-- unknown_answer / stuck_lead / merge_contact (migration 251).
--
-- Only the CHECK on "kind" changes. Every value it allowed before is still
-- allowed, so no row is touched or lost. The check keeps its name,
-- lead_agent_decisions_kind_check, so migrations 218, 245 and 251 run again
-- afterwards find it and leave it alone (each only replaces it when its own
-- value is missing, and 'big_lead' keeps theirs). It is replaced only when it
-- does not allow 'big_lead' yet; the drop and the add run in one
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

  IF def IS NULL OR position('big_lead' IN def) = 0 THEN
    IF def IS NOT NULL THEN
      ALTER TABLE lead_agent_decisions DROP CONSTRAINT lead_agent_decisions_kind_check;
    END IF;
    ALTER TABLE lead_agent_decisions
      ADD CONSTRAINT lead_agent_decisions_kind_check
      CHECK (kind IN ('make_lead', 'assign', 'unknown_answer', 'stuck_lead', 'merge_contact', 'big_lead'));
  END IF;
END $$;
