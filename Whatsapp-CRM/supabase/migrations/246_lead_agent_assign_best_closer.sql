-- 246: Lead AI step 6b - "Best closer" under "Who gets new leads"
--
-- The Lead AI agent can now give a new lead to the person who wins most
-- leads like it (same source), among people signed in and on shift. That is
-- a new value for lead_agent_settings.assign_method, 'best_closer'; the CHECK
-- from migration 217 only allowed round_robin / least_busy / specific / pool.
--
-- Only the CHECK changes. Every value it allowed before is still allowed, so
-- no row is touched or lost, and round robin stays the default. The check
-- keeps its name, lead_agent_settings_assign_method_check, so running 217
-- again afterwards finds it and leaves it alone. It is replaced only when it
-- does not allow 'best_closer' yet; the drop and the add run in one
-- transaction, so no other session ever sees the column unchecked.
-- Safe to run twice.

DO $$
DECLARE
  def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def
  FROM pg_constraint
  WHERE conrelid = 'lead_agent_settings'::regclass
    AND conname = 'lead_agent_settings_assign_method_check';

  IF def IS NULL OR position('best_closer' IN def) = 0 THEN
    IF def IS NOT NULL THEN
      ALTER TABLE lead_agent_settings DROP CONSTRAINT lead_agent_settings_assign_method_check;
    END IF;
    ALTER TABLE lead_agent_settings
      ADD CONSTRAINT lead_agent_settings_assign_method_check
      CHECK (assign_method IN ('round_robin', 'least_busy', 'best_closer', 'specific', 'pool'));
  END IF;
END $$;
