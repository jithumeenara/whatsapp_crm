-- Comment → WhatsApp bridge: a one-time code carried from a private reply on
-- Instagram/Facebook into the customer's first WhatsApp message, so both
-- contacts become one person. Linked only by the code, never a typed number.
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS wa_bridge_codes (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  code              TEXT NOT NULL,
  channel           TEXT NOT NULL CHECK (channel IN ('instagram', 'facebook')),
  -- No foreign key (like comment_rule_runs): the code outlives a deleted comment.
  comment_id        UUID NOT NULL,
  from_id           TEXT NOT NULL,
  source_contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at        TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '14 days'),
  used_at           TIMESTAMPTZ,
  linked_contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS wa_bridge_codes_code_key ON wa_bridge_codes (code);
CREATE INDEX IF NOT EXISTS wa_bridge_codes_comment_idx ON wa_bridge_codes (account_id, comment_id);
