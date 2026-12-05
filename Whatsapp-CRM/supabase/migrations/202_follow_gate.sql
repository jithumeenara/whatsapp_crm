-- 202: Follow gate for comment automations ("comment a word → follow → get the link").
--
-- comment_gates: one row per (comment, automation) that showed the gate card
-- as the comment's one private reply (src/lib/meta/follow-gate.ts). `config`
-- is the step's settings at the time the card was shown, so editing or
-- re-saving the automation (which recreates its steps) never breaks a card
-- already in someone's inbox. `person_id` is who may tap it (the IGSID/PSID
-- Meta returned for the private reply) — a tap from anyone else is ignored.
--
-- gate_links: the one-time content link (/dl/<token>). Only the SHA-256 of
-- the token is stored. The first browser to open it is remembered
-- (device_hash, a hash of a random cookie); a different browser is refused.
--
-- gate_events: what happened, for per-automation stats and the Reel ROI
-- ledger (src/lib/reports/reel-roi.ts counts kinds per comment_gates.post_id).
--
-- follow_gate_verifications: the last time Meta confirmed this commenter
-- follows the business (Instagram only — Facebook Pages have no follow
-- field). from_id is the commenter's id as in social_comments.from_id. The
-- giveaway engine reads account_id, channel, from_id, verified_at.
--
-- No column points at users, so deleting or switching off a member touches
-- none of this. Rows go only with their account. Safe to run twice.

CREATE TABLE IF NOT EXISTS comment_gates (
  id                 UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         UUID         NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  automation_id      UUID         REFERENCES automations(id) ON DELETE SET NULL,
  contact_id         UUID         REFERENCES contacts(id) ON DELETE SET NULL,
  social_comment_id  UUID         REFERENCES social_comments(id) ON DELETE SET NULL,
  channel            TEXT         NOT NULL CHECK (channel IN ('instagram', 'facebook')),
  comment_id         TEXT         NOT NULL CHECK (char_length(comment_id) <= 100),
  post_id            TEXT         CHECK (char_length(post_id) <= 100),
  from_id            TEXT         CHECK (char_length(from_id) <= 64),
  person_id          TEXT         CHECK (char_length(person_id) <= 64),
  config             JSONB        NOT NULL DEFAULT '{}'::jsonb,
  variant            TEXT         CHECK (variant IN ('card', 'quick_reply', 'text')),
  status             TEXT         NOT NULL DEFAULT 'pending'
                                  CHECK (status IN ('pending', 'followed', 'delivered', 'expired', 'failed')),
  checks             INTEGER      NOT NULL DEFAULT 0 CHECK (checks >= 0),
  capped_at          TIMESTAMPTZ,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comment_gates_once_per_comment') THEN
    ALTER TABLE comment_gates
      ADD CONSTRAINT comment_gates_once_per_comment UNIQUE (account_id, channel, comment_id, automation_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS comment_gates_person ON comment_gates (account_id, channel, person_id, created_at DESC);
CREATE INDEX IF NOT EXISTS comment_gates_automation ON comment_gates (automation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS comment_gates_post ON comment_gates (account_id, channel, post_id);

CREATE TABLE IF NOT EXISTS gate_links (
  id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash       TEXT         NOT NULL CHECK (char_length(token_hash) = 64),
  account_id       UUID         NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  gate_id          UUID         NOT NULL REFERENCES comment_gates(id) ON DELETE CASCADE,
  contact_id       UUID         REFERENCES contacts(id) ON DELETE SET NULL,
  target_kind      TEXT         NOT NULL CHECK (target_kind IN ('link', 'file')),
  url              TEXT         CHECK (char_length(url) <= 2000),
  file_id          UUID         REFERENCES file_uploads(id) ON DELETE SET NULL,
  expires_at       TIMESTAMPTZ  NOT NULL,
  device_hash      TEXT         CHECK (char_length(device_hash) = 64),
  first_opened_at  TIMESTAMPTZ,
  open_count       INTEGER      NOT NULL DEFAULT 0 CHECK (open_count >= 0),
  refused_count    INTEGER      NOT NULL DEFAULT 0 CHECK (refused_count >= 0),
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS gate_links_token ON gate_links (token_hash);
CREATE INDEX IF NOT EXISTS gate_links_gate ON gate_links (gate_id);

CREATE TABLE IF NOT EXISTS gate_events (
  id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     UUID         NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  gate_id        UUID         NOT NULL REFERENCES comment_gates(id) ON DELETE CASCADE,
  automation_id  UUID         REFERENCES automations(id) ON DELETE SET NULL,
  kind           TEXT         NOT NULL CHECK (kind IN (
                   'shown', 'tapped', 'followed', 'not_following', 'follow_unknown',
                   'delivered', 'opened', 'capped', 'refused'
                 )),
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS gate_events_account_time ON gate_events (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS gate_events_automation ON gate_events (automation_id, kind);
CREATE INDEX IF NOT EXISTS gate_events_gate ON gate_events (gate_id);

CREATE TABLE IF NOT EXISTS follow_gate_verifications (
  id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   UUID         NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  channel      TEXT         NOT NULL CHECK (channel IN ('instagram', 'facebook')),
  from_id      TEXT         NOT NULL CHECK (char_length(from_id) <= 64),
  verified_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  gate_id      UUID         REFERENCES comment_gates(id) ON DELETE SET NULL,
  contact_id   UUID         REFERENCES contacts(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS follow_gate_verifications_person
  ON follow_gate_verifications (account_id, channel, from_id);
