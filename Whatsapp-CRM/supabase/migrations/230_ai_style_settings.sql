-- 230: How replies are checked for style (conversation-intelligence plan, S3).
--
-- After a reply is written, code checks three things a person would not do:
-- ask several questions in one message, answer in another script than the
-- customer wrote in, or say hello again in the middle of a conversation.
--
-- ai_configs.style_settings: {"checks": "off" | "observe" | "act"}. Off by
-- default. "observe" logs the replies that would be redone; "act" writes
-- such a reply once more. Read with plain SQL (src/lib/ai/reply-style-store.ts),
-- so a server without this column reads "off".
--
-- Safe to run twice.

ALTER TABLE ai_configs ADD COLUMN IF NOT EXISTS style_settings JSONB;
