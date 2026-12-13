-- 226: a supervisor's own choice of branch for one lead.
--
-- Normally a lead's branch is the branch of the WhatsApp number it came in on
-- (migration 225). This column lets a supervisor say "this one belongs to
-- another branch". It wins over the number's branch. Empty means "follow the
-- number"; a lead with neither is "Unassigned". If the branch is removed the
-- column goes back to empty (ON DELETE SET NULL).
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
