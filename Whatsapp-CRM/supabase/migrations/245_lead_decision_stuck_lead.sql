-- 245: Lead AI step 5 - the owner can be asked "move this lead to someone else?"
--
-- When a good lead's owner has left the customer waiting for hours, the Lead
-- AI agent asks the business owner whether to move the lead (buttons: a
-- colleague / Leave with <owner> / Later). That question is a new decision
-- kind, 'stuck_lead'. lead_agent_decisions.kind only allowed make_lead /
-- assign / unknown_answer (migration 218).
--
-- Only the CHECK on "kind" changes. Every value it allowed before is still
-- allowed, so no row is touched or lost. The check keeps its name,
-- lead_agent_decisions_kind_check, so running 218 again afterwards finds it
-- and leaves it alone. It is replaced only when it does not allow
-- 'stuck_lead' yet; the drop and the add run in one transaction, so no other
-- session ever sees the column unchecked. Safe to run twice.

DO $$
DECLARE
  def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def
  FROM pg_constraint
  WHERE conrelid = 'lead_agent_decisions'::regclass
    AND conname = 'lead_agent_decisions_kind_check';

  IF def IS NULL OR position('stuck_lead' IN def) = 0 THEN
    IF def IS NOT NULL THEN
      ALTER TABLE lead_agent_decisions DROP CONSTRAINT lead_agent_decisions_kind_check;
    END IF;
    ALTER TABLE lead_agent_decisions
      ADD CONSTRAINT lead_agent_decisions_kind_check
      CHECK (kind IN ('make_lead', 'assign', 'unknown_answer', 'stuck_lead'));
  END IF;
END $$;
