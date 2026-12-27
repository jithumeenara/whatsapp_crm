-- 247: Lead AI step 7a - win back lost leads when there is an offer
--
-- The owner writes an offer in their own words ("Rs 2,000 off the fee until
-- 31 January"), picks which of the business's own lost reasons it answers
-- ("Price too high") and when it ends. Lead AI then writes a win-back
-- message for leads lost for those reasons in the last 180 days, at most 30
-- a day. Every message waits for a person to approve it in the lead's Lead
-- AI card; nothing is sent on its own. The drafts themselves are ordinary
-- lead_agent_actions rows (payload win_back_offer_id), so the approve path
-- and its checks are the ones every draft already goes through.
--
-- This table keeps only the offer. Ending it (by date or by the owner)
-- clears its drafts that were not sent yet; the row itself stays, so the
-- history of what was offered is kept. Removing the account removes its
-- offers; a member who wrote one cannot be deleted while it exists
-- (ON DELETE RESTRICT, migration 132's rule).
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS lead_agent_offers (
  id                UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        UUID         NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  offer_text        TEXT         NOT NULL,
  reasons           TEXT[]       NOT NULL DEFAULT '{}',
  template          TEXT,
  template_language TEXT,
  ends_at           TIMESTAMPTZ  NOT NULL,
  status            TEXT         NOT NULL DEFAULT 'active',
  created_by        UUID         REFERENCES users(id) ON DELETE RESTRICT,
  ended_by          UUID         REFERENCES users(id) ON DELETE RESTRICT,
  ended_at          TIMESTAMPTZ,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_offers_status_check') THEN
    ALTER TABLE lead_agent_offers
      ADD CONSTRAINT lead_agent_offers_status_check CHECK (status IN ('active', 'ended'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_offers_text_check') THEN
    ALTER TABLE lead_agent_offers
      ADD CONSTRAINT lead_agent_offers_text_check CHECK (char_length(offer_text) BETWEEN 1 AND 500);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_agent_offers_reasons_check') THEN
    ALTER TABLE lead_agent_offers
      ADD CONSTRAINT lead_agent_offers_reasons_check CHECK (cardinality(reasons) BETWEEN 1 AND 20);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS lead_agent_offers_account_status
  ON lead_agent_offers (account_id, status, ends_at);
