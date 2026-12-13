-- 225: branches of a business, and the branch of each WhatsApp number.
--
-- A business with several offices or shops can name them here. A WhatsApp
-- number may belong to one branch; every lead that comes in on that number
-- then counts for that branch in the Branch report (migration 226 lets a
-- supervisor override it for one lead). A branch is never deleted by the app:
-- it is switched off (is_active = false), and a number or lead that points at
-- a removed branch falls back to "Unassigned" (ON DELETE SET NULL).
-- Names are unique per business, ignoring capitals and spaces at the ends.
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS branches (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name       TEXT        NOT NULL,
  is_active  BOOLEAN     NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'branches_name_check') THEN
    ALTER TABLE branches
      ADD CONSTRAINT branches_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 80);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS branches_account_name_unique ON branches (account_id, lower(name));
CREATE INDEX IF NOT EXISTS branches_account_idx ON branches (account_id);

ALTER TABLE whatsapp_config ADD COLUMN IF NOT EXISTS branch_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_config_branch_id_fkey') THEN
    ALTER TABLE whatsapp_config
      ADD CONSTRAINT whatsapp_config_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS whatsapp_config_branch_idx ON whatsapp_config (branch_id) WHERE branch_id IS NOT NULL;
