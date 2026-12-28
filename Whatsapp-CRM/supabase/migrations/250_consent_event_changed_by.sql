-- 250: Lead AI step 7c - who changed a person's consent
--
-- contact_consent_events (migration 240) records each time a person agreed
-- to or stopped offers, and how (STOP word, WhatsApp's stop button). When a
-- team member changes it by hand on the contact page, or two contacts are
-- merged, the history now also says who did it, so the contact page can
-- show "Stopped - changed by Anu". Empty for changes the customer made.
--
-- A member who changed someone's consent cannot be deleted while the row
-- exists (ON DELETE RESTRICT, migration 132); members are switched off,
-- never deleted. Rows stay append-only.
-- Safe to run twice.

ALTER TABLE contact_consent_events
  ADD COLUMN IF NOT EXISTS changed_by UUID REFERENCES users(id) ON DELETE RESTRICT;
