-- 237: lead temperature (conversation-intelligence plan, S5).
--
-- conversation_memory.stage: the latest reading of how far along the
-- customer is (enquiry / interested / qualified / hot / not_interested),
-- with the customer's own words as evidence, decided in code
-- (src/lib/ai/temperature.ts). ai_configs.temperature_settings: off /
-- observe / act. Both read and written with plain SQL, so a server
-- without this migration reads "off" and keeps saving conversation notes.
--
-- Safe to run twice.

ALTER TABLE conversation_memory ADD COLUMN IF NOT EXISTS stage JSONB;
ALTER TABLE ai_configs ADD COLUMN IF NOT EXISTS temperature_settings JSONB;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'conversation_memory_stage_check') THEN
    ALTER TABLE conversation_memory
      ADD CONSTRAINT conversation_memory_stage_check
      CHECK (stage IS NULL OR (jsonb_typeof(stage) = 'object' AND length(stage::text) <= 4000));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_configs_temperature_settings_check') THEN
    ALTER TABLE ai_configs
      ADD CONSTRAINT ai_configs_temperature_settings_check
      CHECK (temperature_settings IS NULL OR jsonb_typeof(temperature_settings) = 'object');
  END IF;
END $$;
