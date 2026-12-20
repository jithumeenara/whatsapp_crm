-- 240: marketing consent history (conversation-intelligence plan, S8).
--
-- contacts keeps only the latest consent (opt_in_status, opted_out_at,
-- opt_in_source); a START after a STOP overwrites the record of the STOP.
-- India's DPDP Act asks a business to show when and how a person agreed
-- or withdrew, so every change is appended here (src/lib/broadcasts/
-- opt-out.ts setMarketingConsent). Append-only: the app never updates or
-- deletes a row. A removed contact leaves its rows (contact_id becomes
-- NULL, the phone stays); only removing the whole account takes them.
--
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS contact_consent_events (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID         NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id  UUID         REFERENCES contacts(id) ON DELETE SET NULL,
  phone       TEXT         CHECK (phone IS NULL OR char_length(phone) <= 32),
  status      TEXT         NOT NULL CHECK (status IN ('opted_in', 'opted_out')),
  source      TEXT         NOT NULL CHECK (char_length(source) <= 40),
  at          TIMESTAMPTZ  NOT NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Only a local test database ran an early draft of this file (no server
-- did); this adds its missing column and changes nothing else.
ALTER TABLE contact_consent_events ADD COLUMN IF NOT EXISTS phone TEXT;

CREATE INDEX IF NOT EXISTS contact_consent_events_contact ON contact_consent_events (contact_id, at DESC);
CREATE INDEX IF NOT EXISTS contact_consent_events_account ON contact_consent_events (account_id, at DESC);
