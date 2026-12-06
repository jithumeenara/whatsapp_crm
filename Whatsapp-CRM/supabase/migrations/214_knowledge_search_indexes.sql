-- 214: search by words.
--
-- ai_knowledge_embeddings kept only a passage's hash and vector, so the words
-- of a passage could not be searched in Postgres. This adds:
--   context       the one-line "what is this passage about" written before
--                 the passage is embedded (contextual retrieval)
--   content_text  context + passage text, what the full-text and trigram
--                 indexes read. NULL on rows trained before this migration;
--                 the app fills it in at the next sync (no model call, nothing
--                 re-embeds: the hash is unchanged) and uses its in-app word
--                 overlap until then.
-- Safe to run twice. Nothing is dropped or rewritten. The optional piece
-- (pg_trgm) is created inside a block that logs a NOTICE and carries on, so a
-- database user without superuser rights still migrates and the app works
-- without it. No vector index is added: the app's meaning search is an exact
-- scan filtered to one AI config first, which an HNSW index would not serve.

ALTER TABLE ai_knowledge_embeddings ADD COLUMN IF NOT EXISTS context TEXT;
ALTER TABLE ai_knowledge_embeddings ADD COLUMN IF NOT EXISTS content_text TEXT;

-- Full-text, 'simple' configuration: no stemmer, so it is safe for Malayalam
-- and Manglish. The app queries with exactly this expression.
CREATE INDEX IF NOT EXISTS ai_knowledge_embeddings_fts_idx
  ON ai_knowledge_embeddings USING gin (to_tsvector('simple', coalesce(content_text, '')));

-- Trigram similarity for short tokens, codes and names (needs pg_trgm).
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION
  WHEN insufficient_privilege THEN
    RAISE NOTICE 'pg_trgm not created (no superuser rights); the app searches without it';
  WHEN OTHERS THEN
    RAISE NOTICE 'pg_trgm not created: %', SQLERRM;
END
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    CREATE INDEX IF NOT EXISTS ai_knowledge_embeddings_trgm_idx
      ON ai_knowledge_embeddings USING gin (content_text gin_trgm_ops);
  ELSE
    RAISE NOTICE 'pg_trgm missing: trigram index skipped';
  END IF;
EXCEPTION
  WHEN OTHERS THEN
    RAISE NOTICE 'trigram index skipped: %', SQLERRM;
END
$$;
