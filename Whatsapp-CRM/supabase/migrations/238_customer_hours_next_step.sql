-- 238: hours for customers and the suggested next step
-- (conversation-intelligence plan, S6).
--
-- ai_configs.customer_hours: when the business sees customers (OP timings,
-- showroom or class hours) in the same shape as a member's rota, so the
-- assistant knows "closed for the rest of today" and never agrees to it.
-- ai_configs.next_step_settings: off / observe / act for the next-step
-- suggestion. conversation_memory.next_step: the latest suggestion for a
-- chat, checked in code (src/lib/ai/next-step.ts). All read and written
-- with plain SQL, so a server without this migration keeps working.
--
-- Safe to run twice.

ALTER TABLE ai_configs ADD COLUMN IF NOT EXISTS customer_hours JSONB;
ALTER TABLE ai_configs ADD COLUMN IF NOT EXISTS next_step_settings JSONB;
ALTER TABLE conversation_memory ADD COLUMN IF NOT EXISTS next_step JSONB;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_configs_customer_hours_check') THEN
    ALTER TABLE ai_configs
      ADD CONSTRAINT ai_configs_customer_hours_check
      CHECK (customer_hours IS NULL OR (jsonb_typeof(customer_hours) = 'object' AND length(customer_hours::text) <= 4000));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_configs_next_step_settings_check') THEN
    ALTER TABLE ai_configs
      ADD CONSTRAINT ai_configs_next_step_settings_check
      CHECK (next_step_settings IS NULL OR jsonb_typeof(next_step_settings) = 'object');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'conversation_memory_next_step_check') THEN
    ALTER TABLE conversation_memory
      ADD CONSTRAINT conversation_memory_next_step_check
      CHECK (next_step IS NULL OR (jsonb_typeof(next_step) = 'object' AND length(next_step::text) <= 4000));
  END IF;
END $$;
