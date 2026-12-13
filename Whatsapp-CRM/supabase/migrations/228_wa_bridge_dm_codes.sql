-- 228: WhatsApp link codes from Instagram / Messenger chats, not only comments.
--
-- The AI offers "continue on WhatsApp" in a DM. That link was a plain wa.me
-- link, so a customer who followed it became a second contact and a second
-- lead. It now carries the same one-time code as the comment bridge (208),
-- so their two contacts become one when they write from WhatsApp.
-- A DM code has no comment, so comment_id may be empty; a DM code is found
-- again by the contact it was made for.
--
-- Safe to run twice.

ALTER TABLE wa_bridge_codes ALTER COLUMN comment_id DROP NOT NULL;

CREATE INDEX IF NOT EXISTS wa_bridge_codes_contact_idx
  ON wa_bridge_codes (account_id, source_contact_id, channel)
  WHERE comment_id IS NULL;
