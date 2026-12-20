-- 241: how much of each AI call's input Google reused from its cache.
--
-- Gemini reuses the work on a prompt's opening when it matches a recent
-- request ("implicit caching") and bills those input tokens at a lower
-- rate. The cost estimate already used that count, but it was never
-- saved, so nobody could see whether the reuse was happening at all.
-- Saved per call, the Usage tab can show the share, and RAG plan Phase C
-- (context caching) can be decided on measured numbers.
--
-- Nullable, no default: NULL = recorded before this column existed (or
-- by a provider that does not report it), 0 = nothing reused. Written and
-- read with plain SQL, so the Prisma model is unchanged.
--
-- Safe to run twice.

ALTER TABLE ai_usage_events ADD COLUMN IF NOT EXISTS cached_input_tokens integer;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ai_usage_events_cached_input_tokens_check'
  ) THEN
    ALTER TABLE ai_usage_events
      ADD CONSTRAINT ai_usage_events_cached_input_tokens_check
      CHECK (cached_input_tokens IS NULL OR cached_input_tokens >= 0);
  END IF;
END $$;
