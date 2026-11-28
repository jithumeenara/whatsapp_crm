-- Per-number settings for workspaces with several WhatsApp numbers
-- (docs/plans/whatsapp-multi-number-coexistence-plan.md, phase 2):
-- which team a new chat on this number goes to (round robin), and the
-- assistant's persona on this number ("Admissions desk, Malayalam first").
-- Read and written with plain SQL (src/lib/whatsapp/number-settings.ts).
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS whatsapp_number_settings (
  whatsapp_config_id  UUID PRIMARY KEY REFERENCES whatsapp_config(id) ON DELETE CASCADE,
  account_id          UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- 'none' (as today) or 'round_robin' among team_user_ids.
  assign_mode         TEXT NOT NULL DEFAULT 'none' CHECK (assign_mode IN ('none', 'round_robin')),
  team_user_ids       UUID[] NOT NULL DEFAULT '{}',
  last_assigned_index INTEGER NOT NULL DEFAULT -1,
  ai_persona          TEXT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS whatsapp_number_settings_account_idx ON whatsapp_number_settings (account_id);
