-- 205: Fair giveaway engine (src/lib/meta/giveaway.ts).
--
-- A business runs a giveaway on one of its Instagram / Facebook posts.
-- Winners are picked from that post's comments (social_comments) by clear
-- rules, with a provably fair draw:
--   close → a random seed is made; only its SHA-256 (seed_hash) and the
--           hash of the frozen entry list (entries_hash) are published;
--   draw  → winners come from HMAC-SHA256(seed, entries_hash:index) and the
--           seed is revealed, so anyone can re-run the draw.
-- Every step is written to giveaway_audit.
--
-- Account links are ON DELETE CASCADE (the workspace's own data); the
-- link to users is ON DELETE RESTRICT (migration 132: removing a member
-- never deletes business data). Safe to run twice.

CREATE TABLE IF NOT EXISTS giveaways (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  channel        TEXT        NOT NULL,
  post_id        TEXT        NOT NULL,
  post_permalink TEXT,
  post_caption   TEXT,
  title          TEXT        NOT NULL,
  rules          JSONB       NOT NULL DEFAULT '{}'::jsonb,
  starts_at      TIMESTAMPTZ NOT NULL,
  ends_at        TIMESTAMPTZ NOT NULL,
  winners_count  INTEGER     NOT NULL DEFAULT 1,
  status         TEXT        NOT NULL DEFAULT 'draft',
  public_token   TEXT        NOT NULL,
  seed_hash      TEXT,
  -- Kept secret until status = 'drawn'; never sent anywhere before that.
  seed           TEXT,
  entries_hash   TEXT,
  entries_count  INTEGER,
  closed_at      TIMESTAMPTZ,
  drawn_at       TIMESTAMPTZ,
  created_by     UUID        REFERENCES users(id) ON DELETE RESTRICT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'giveaways_channel_check') THEN
    ALTER TABLE giveaways ADD CONSTRAINT giveaways_channel_check CHECK (channel IN ('instagram', 'facebook'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'giveaways_status_check') THEN
    ALTER TABLE giveaways ADD CONSTRAINT giveaways_status_check CHECK (status IN ('draft', 'closed', 'drawn'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'giveaways_winners_count_check') THEN
    ALTER TABLE giveaways ADD CONSTRAINT giveaways_winners_count_check CHECK (winners_count BETWEEN 1 AND 100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'giveaways_window_check') THEN
    ALTER TABLE giveaways ADD CONSTRAINT giveaways_window_check CHECK (ends_at > starts_at);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS giveaways_public_token_key ON giveaways (public_token);
-- One closed or drawn giveaway per post (no secret re-draws).
CREATE UNIQUE INDEX IF NOT EXISTS giveaways_one_closed_per_post ON giveaways (account_id, channel, post_id) WHERE status <> 'draft';
CREATE INDEX IF NOT EXISTS giveaways_account_idx ON giveaways (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS giveaway_entries (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  giveaway_id       UUID        NOT NULL REFERENCES giveaways(id) ON DELETE CASCADE,
  account_id        UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  from_id           TEXT        NOT NULL,
  -- sha256(giveaway id + ':' + from_id): the id the public proof uses.
  entry_id          TEXT        NOT NULL,
  display           TEXT,
  first_comment_id  TEXT,
  first_comment_at  TIMESTAMPTZ,
  eligible          BOOLEAN     NOT NULL DEFAULT false,
  reason            TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT giveaway_entries_one_per_person UNIQUE (giveaway_id, from_id)
);
CREATE INDEX IF NOT EXISTS giveaway_entries_list_idx ON giveaway_entries (giveaway_id, eligible, entry_id);

CREATE TABLE IF NOT EXISTS giveaway_winners (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  giveaway_id  UUID        NOT NULL REFERENCES giveaways(id) ON DELETE CASCADE,
  account_id   UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  rank         INTEGER     NOT NULL,
  from_id      TEXT        NOT NULL,
  entry_id     TEXT        NOT NULL,
  display      TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT giveaway_winners_rank_once UNIQUE (giveaway_id, rank),
  CONSTRAINT giveaway_winners_person_once UNIQUE (giveaway_id, from_id)
);

CREATE TABLE IF NOT EXISTS giveaway_audit (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  giveaway_id  UUID        NOT NULL REFERENCES giveaways(id) ON DELETE CASCADE,
  account_id   UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Who did it: a user, or NULL for the system.
  actor        UUID        REFERENCES users(id) ON DELETE RESTRICT,
  action       TEXT        NOT NULL,
  detail       JSONB       NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS giveaway_audit_giveaway_idx ON giveaway_audit (giveaway_id, at);
