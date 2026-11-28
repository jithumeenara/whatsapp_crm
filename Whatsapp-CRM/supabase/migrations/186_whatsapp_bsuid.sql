-- WhatsApp business-scoped user IDs (BSUID) and usernames (Meta, 2026).
-- https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids
--
-- Webhooks now carry contacts[].user_id (e.g. "US.13491208655302741918")
-- and, when the customer adopted one, contacts[].profile.username. A
-- customer with a username may arrive with no phone at all, so the BSUID
-- is remembered per contact for the day we must find them without one.
--
-- Read and written with plain SQL (src/lib/whatsapp/bsuid.ts), not in
-- prisma/schema.prisma, so a server without this migration keeps working.
-- Safe to run twice.

ALTER TABLE contacts ADD COLUMN IF NOT EXISTS wa_user_id TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS wa_username TEXT;

-- One contact per BSUID in a workspace. A BSUID is scoped to the business
-- portfolio, so the same id in two workspaces is two separate contacts.
CREATE UNIQUE INDEX IF NOT EXISTS contacts_account_wa_user_id
  ON contacts (account_id, wa_user_id)
  WHERE wa_user_id IS NOT NULL;
