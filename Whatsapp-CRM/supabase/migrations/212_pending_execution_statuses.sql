-- 212: waiting automation runs can be "cancelled" or "expired".
--
-- automation_pending_executions.status only allowed pending / running /
-- done / failed (migration 006). The app already writes 'cancelled' when an
-- automation's steps are replaced (cancelWaitingRuns), which that CHECK
-- refused, so saving an automation with waiting runs failed. The server's
-- resume sweep also marks runs left far past their time as 'expired'
-- instead of sending months-old follow-ups.
--
-- Only the CHECK on "status" changes; every value it allowed before is
-- still allowed, so no row is touched. Safe to run twice: the old CHECK is
-- looked up and dropped if present, and the new one is added only when
-- it is not there yet.

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT con.conname
    FROM pg_constraint con
    WHERE con.conrelid = 'automation_pending_executions'::regclass
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%status%'
      AND con.conname <> 'automation_pending_executions_status_check_v2'
  LOOP
    EXECUTE format('ALTER TABLE automation_pending_executions DROP CONSTRAINT %I', c.conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'automation_pending_executions'::regclass
      AND conname = 'automation_pending_executions_status_check_v2'
  ) THEN
    ALTER TABLE automation_pending_executions
      ADD CONSTRAINT automation_pending_executions_status_check_v2
      CHECK (status IN ('pending', 'running', 'done', 'failed', 'cancelled', 'expired'));
  END IF;
END $$;
