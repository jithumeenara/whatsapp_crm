-- 211: let an automation step hang under an A/B split.
--
-- automation_steps.branch and automation_pending_executions.branch only
-- allowed 'yes' / 'no' (a condition's two paths). An A/B split has 2-4
-- paths, stored as 'v0' .. 'v3' (the variant's position). No new table or
-- column: which variant a run took is written to the existing step log
-- (automation_logs.steps_executed).
--
-- Safe to run twice: each old CHECK on "branch" is looked up and dropped
-- if present, and the new one is added only when it is not there yet.

DO $$
DECLARE
  t text;
  c record;
BEGIN
  FOREACH t IN ARRAY ARRAY['automation_steps', 'automation_pending_executions'] LOOP
    FOR c IN
      SELECT con.conname
      FROM pg_constraint con
      WHERE con.conrelid = t::regclass
        AND con.contype = 'c'
        AND pg_get_constraintdef(con.oid) LIKE '%branch%'
        AND con.conname <> t || '_branch_check_v2'
    LOOP
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', t, c.conname);
    END LOOP;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = t::regclass AND conname = t || '_branch_check_v2'
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I CHECK (branch IS NULL OR branch IN (''yes'', ''no'', ''v0'', ''v1'', ''v2'', ''v3''))',
        t, t || '_branch_check_v2'
      );
    END IF;
  END LOOP;
END $$;
