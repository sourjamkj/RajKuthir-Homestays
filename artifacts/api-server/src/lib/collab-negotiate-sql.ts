/**
 * The collab_negotiations migration, kept free of imports so a test can check it
 * against the Drizzle schema without opening a database pool.
 * collab-repo.ts creates this table first with a narrower shape, so every column
 * added since must also appear here as ADD COLUMN IF NOT EXISTS.
 */
export const NEGOTIATION_SQL = `
CREATE TABLE IF NOT EXISTS collab_negotiations (
  igsid           text PRIMARY KEY,
  channel         text NOT NULL DEFAULT 'instagram',
  state           text NOT NULL DEFAULT 'asking_handle',
  creator_handle  text,
  followers       integer,
  avg_views       integer,
  insights_summary text,
  content_theme   text,
  mentions_stay   boolean NOT NULL DEFAULT false,
  proposed_check_in text,
  proposed_check_out text,
  proposed_nights   integer,
  proposed_party    integer,
  proposed_kind     text,
  proposed_value    integer,
  offer_id          uuid,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS rationale text;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS creator_tier text;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS negotiation_rounds integer NOT NULL DEFAULT 0;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS cash_asks integer NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS collab_negotiation_log (
  id             serial PRIMARY KEY,
  igsid_hash     text NOT NULL,
  tier           text,
  event          text NOT NULL,
  outcome        text NOT NULL,
  offered_nights integer,
  rounds         integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS collab_negotiation_log_created_idx ON collab_negotiation_log (created_at DESC);
-- collab-repo.ts creates this table first with a narrower shape, so the CREATE above can be a no-op in production.
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS proposed_check_in text;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS proposed_check_out text;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS proposed_nights integer;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS proposed_party integer;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS min_nights integer;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS max_nights integer;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS max_guests integer;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS allow_pets boolean;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS stay_from text;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS stay_to text;
`;
