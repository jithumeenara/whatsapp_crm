-- 236: industry playbook per account (conversation-intelligence plan, S4).
--
-- ai_configs.playbook_settings holds { enabled, preset, playbook }: how the
-- business wants enquiries moved forward (goal, details to find out, buying
-- signals, the step to offer, tone, when to bring in the team, what never to
-- do, customer words). Read with plain SQL (src/lib/ai/playbook-store.ts), so
-- a server without this column reads "off". Capped at 20 000 characters.
--
-- Safe to run twice.

ALTER TABLE ai_configs ADD COLUMN IF NOT EXISTS playbook_settings JSONB;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ai_configs_playbook_settings_check'
  ) THEN
    ALTER TABLE ai_configs
      ADD CONSTRAINT ai_configs_playbook_settings_check
      CHECK (
        playbook_settings IS NULL
        OR (jsonb_typeof(playbook_settings) = 'object' AND length(playbook_settings::text) <= 20000)
      );
  END IF;
END $$;
