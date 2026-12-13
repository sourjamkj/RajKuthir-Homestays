import test from "node:test";
import assert from "node:assert/strict";
import { NEGOTIATION_SQL } from "./collab-negotiate-sql.ts";

// Every column lib/db/src/schema/collabs.ts reads from collab_negotiations.
const DRIZZLE_COLUMNS = [
  "igsid", "channel", "state", "creator_handle", "followers", "avg_views", "insights_summary", "content_theme",
  "mentions_stay", "proposed_kind", "proposed_value", "min_nights", "max_nights", "max_guests", "allow_pets",
  "stay_from", "stay_to", "deliverables_note", "rationale", "offer_id", "proposed_check_in", "proposed_check_out",
  "proposed_nights", "proposed_party", "creator_tier", "negotiation_rounds", "cash_asks", "updated_at",
];

// The narrower table collab-repo.ts creates first in production. A column outside this list
// only reaches an existing table through an ADD COLUMN IF NOT EXISTS line.
const COLLAB_REPO_CREATE_COLUMNS = [
  "igsid", "channel", "state", "creator_handle", "followers", "avg_views", "insights_summary", "content_theme",
  "mentions_stay", "proposed_kind", "proposed_value", "min_nights", "max_nights", "max_guests", "allow_pets",
  "stay_from", "stay_to", "deliverables_note", "rationale", "offer_id", "updated_at",
];

test("the negotiation migration adds every schema column the first table lacks", () => {
  for (const col of DRIZZLE_COLUMNS) {
    if (COLLAB_REPO_CREATE_COLUMNS.includes(col)) continue;
    assert.match(
      NEGOTIATION_SQL,
      new RegExp(`ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS ${col}\\b`),
      `missing ADD COLUMN for ${col}`,
    );
  }
});

test("the three CMO columns are added with safe defaults", () => {
  assert.match(NEGOTIATION_SQL, /ADD COLUMN IF NOT EXISTS creator_tier text;/);
  assert.match(NEGOTIATION_SQL, /ADD COLUMN IF NOT EXISTS negotiation_rounds integer NOT NULL DEFAULT 0;/);
  assert.match(NEGOTIATION_SQL, /ADD COLUMN IF NOT EXISTS cash_asks integer NOT NULL DEFAULT 0;/);
});
