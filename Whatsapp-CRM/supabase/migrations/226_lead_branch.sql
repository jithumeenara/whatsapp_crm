-- 226: a supervisor's own choice of branch for one lead.
--
-- Normally a lead's branch is the branch of the WhatsApp number it came in on
-- (migration 225). This column lets a supervisor say "this one belongs to
-- another branch". It wins over the number's branch. Empty means "follow the
-- number"; a lead with neither is "Unassigned". If the branch is removed the
-- column goes back to empty (ON DELETE SET NULL).
--
-- History must not move when a number is later given another branch, so a new
-- lead that arrives on a number with a branch gets that branch written into this
-- column at once (a BEFORE INSERT trigger). Leads from before this migration have
-- no such record and keep following their number's current branch. The column
-- therefore holds either the branch a lead arrived in or a supervisor's override;
-- both mean "this lead belongs here". Setting it empty goes back to the number.
-- Safe to run twice.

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
    SELECT wc.branch_id INTO NEW.branch_id
    FROM whatsapp_config wc
    WHERE wc.id = NEW.whatsapp_config_id AND wc.account_id = NEW.account_id;
  END IF;
  RETURN NEW;
END
$fn$ LANGUAGE plpgsql;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'leads_arrival_branch' AND NOT tgisinternal) THEN
    CREATE TRIGGER leads_arrival_branch BEFORE INSERT ON leads
      FOR EACH ROW EXECUTE FUNCTION leads_set_arrival_branch();
  END IF;
END $$;
