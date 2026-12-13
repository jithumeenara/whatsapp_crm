-- 226: the branch a lead belongs to.
--
-- One rule: a lead keeps the branch it was given when it arrived (or the branch
-- a supervisor chose). Moving a WhatsApp number to another branch later never
-- moves a lead that already arrived. A new lead that comes in on a number with
-- a switched-on branch gets that branch written into this column at once (a
-- BEFORE INSERT trigger); a lead from Instagram, Messenger, a website or a form
-- has no number, so a supervisor chooses its branch. If the lead's own branch is
-- switched off, reports count it under its number's current branch, or
-- Unassigned. Leads from before this migration have an empty column: the first
-- time a number is given a branch the app stamps its empty leads (see
-- setNumberBranch), and when a number moves, empty leads are stamped with the
-- branch they were counted under. "Use the number's branch" writes the number's
-- current branch. If a branch is removed the column goes back to empty
-- (ON DELETE SET NULL). Safe to run twice.

ALTER TABLE leads ADD COLUMN IF NOT EXISTS branch_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_branch_id_fkey') THEN
    ALTER TABLE leads
      ADD CONSTRAINT leads_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS leads_account_branch_idx ON leads (account_id, branch_id);

CREATE OR REPLACE FUNCTION leads_set_arrival_branch() RETURNS trigger AS $fn$
BEGIN
  IF NEW.branch_id IS NULL AND NEW.whatsapp_config_id IS NOT NULL THEN
    -- Only a branch of this business that is switched on.
    SELECT b.id INTO NEW.branch_id
    FROM whatsapp_config wc
    JOIN branches b ON b.id = wc.branch_id AND b.account_id = NEW.account_id AND b.is_active = true
    WHERE wc.id = NEW.whatsapp_config_id AND wc.account_id = NEW.account_id;
  END IF;
  RETURN NEW;
END
$fn$ LANGUAGE plpgsql SET search_path = public;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'leads_arrival_branch' AND tgrelid = 'leads'::regclass AND NOT tgisinternal) THEN
    CREATE TRIGGER leads_arrival_branch BEFORE INSERT ON leads
      FOR EACH ROW EXECUTE FUNCTION leads_set_arrival_branch();
  END IF;
END $$;
