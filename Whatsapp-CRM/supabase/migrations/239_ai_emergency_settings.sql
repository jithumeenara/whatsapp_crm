-- 239: medical emergency messages (conversation-intelligence plan, S7).
--
-- ai_configs.emergency_settings: { enabled, line, message }. When on, a
-- customer message describing an emergency (chest pain, breathing
-- trouble, heavy bleeding, unconscious...) is answered in code with the
-- business's emergency number before the model is called, the chat is
-- handed to a person and the team is alerted (src/lib/ai/emergency.ts).
-- Read and written with plain SQL, so a server without this migration
-- keeps working with the feature off.
--
-- Safe to run twice.

ALTER TABLE ai_configs ADD COLUMN IF NOT EXISTS emergency_settings JSONB;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_configs_emergency_settings_check') THEN
    ALTER TABLE ai_configs
      ADD CONSTRAINT ai_configs_emergency_settings_check
      CHECK (emergency_settings IS NULL OR (jsonb_typeof(emergency_settings) = 'object' AND length(emergency_settings::text) <= 2000));
  END IF;
END $$;
