-- 244: leads.status may only hold one of the lead statuses.
--
-- BUGS.md "lead status accepts any text": a bad status hid the lead from
-- every status filter. The routes now check it (src/lib/leads/statuses.ts);
-- this makes the database refuse any other value as well. The list must stay
-- equal to LEAD_STATUSES (statuses.migration.test.ts checks it). A business's
-- own funnel stages are separate and map onto these, so this fits any industry.
--
-- Added only when every lead already passes. If some lead holds another
-- value, nothing is added and a notice gives the count: a check added over a
-- bad row would make that lead fail on every later save (notes, score,
-- assignment). Correct those leads in the app, then run this file again.
-- No row is changed by this migration.
--
-- Safe to run twice.

DO $$
DECLARE
  bad integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'leads_status_check' AND conrelid = 'leads'::regclass
  ) THEN
    SELECT count(*) INTO bad FROM leads
    WHERE status IS NULL
       OR status NOT IN ('new', 'open', 'call_not_connected', 'visited', 'appointment_fixed', 'follow_up', 'closed');
    IF bad = 0 THEN
      ALTER TABLE leads
        ADD CONSTRAINT leads_status_check
        CHECK (status IN ('new', 'open', 'call_not_connected', 'visited', 'appointment_fixed', 'follow_up', 'closed'));
    ELSE
      RAISE NOTICE '244: % lead(s) hold a status outside the list; the database check was not added. The app still refuses new bad values. Correct those leads, then run 244 again.', bad;
    END IF;
  ELSE
    RAISE NOTICE '244: leads_status_check already exists: %',
      (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'leads_status_check' AND conrelid = 'leads'::regclass);
  END IF;
END $$;
