import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

test("reviews migration: the boot copy matches src/db/reviews.sql", () => {
  const sql = readFileSync(path.join(here, "../db/reviews.sql"), "utf8");
  const ts = readFileSync(path.join(here, "reviews-migrate.ts"), "utf8");
  const marker = "REVIEWS_MIGRATION_SQL = `";
  const start = ts.indexOf(marker) + marker.length;
  const end = ts.indexOf("`;", start);
  assert.equal(ts.slice(start, end), sql);
});

test("reviews migration: additive only", () => {
  const sql = readFileSync(path.join(here, "../db/reviews.sql"), "utf8");
  assert.doesNotMatch(sql, /\b(DROP|DELETE|TRUNCATE|UPDATE)\b/i);
  assert.doesNotMatch(sql, /\bALTER\s+(?!TABLE\s+whatsapp_messages\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS)/i);
  for (const statement of sql.match(/CREATE (?:UNIQUE )?(?:TABLE|INDEX)\b[\s\S]*?;/g) ?? []) {
    assert.match(statement, /IF NOT EXISTS/, statement);
  }
});

test("reviews migration: every column of the Drizzle schema is created", () => {
  const sql = readFileSync(path.join(here, "../db/reviews.sql"), "utf8");
  const schema = readFileSync(path.join(here, "../../../../lib/db/src/schema/reviews.ts"), "utf8");
  for (const [, column] of schema.matchAll(/\b(?:text|integer|uuid|timestamp)\("([a-z_]+)"/g)) {
    assert.match(sql, new RegExp(`\\n  ${column}\\s`), column);
  }
});


test("reviews migration: upgrades legacy outbox columns before dependent indexes", () => {
  const sql = readFileSync(path.join(here, "../db/reviews.sql"), "utf8");
  const addEnquiryId = sql.indexOf("ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS enquiry_id uuid");
  const addDeliveryStatus = sql.indexOf("ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS delivery_status text");
  const enquiryIndex = sql.indexOf("CREATE INDEX IF NOT EXISTS whatsapp_enquiry_idx");
  assert.ok(addEnquiryId >= 0, "adds enquiry_id for existing outbox tables");
  assert.ok(addDeliveryStatus >= 0, "adds delivery_status for existing outbox tables");
  assert.ok(enquiryIndex >= 0, "creates the enquiry index");
  assert.ok(addEnquiryId < enquiryIndex, "enquiry_id exists before its index is created");
  assert.ok(addDeliveryStatus < enquiryIndex, "delivery_status is upgraded before dependent schema work");
});

test("reviews migration: WhatsApp outbox contains every Drizzle column", () => {
  const sql = readFileSync(path.join(here, "../db/reviews.sql"), "utf8");
  const schema = readFileSync(path.join(here, "../../../../lib/db/src/schema/messages.ts"), "utf8");
  const boot = readFileSync(path.join(here, "reviews-migrate.ts"), "utf8");
  for (const [, column] of schema.matchAll(/\b(?:uuid|text|integer|jsonb|timestamp)\("([a-z_]+)"/g)) {
    assert.match(sql, new RegExp("\\b" + column + "\\b"), "missing WhatsApp outbox column: " + column);
  }
  for (const kind of ["booking_confirmed", "checkin_reminder", "checkout_today", "review_request", "checkin_welcome", "verification_reminder", "owner_new_booking", "enquiry_quote"]) {
    assert.ok(sql.includes("\x27" + kind + "\x27") || boot.includes("ADD VALUE IF NOT EXISTS '" + kind + "'"), "missing WhatsApp message kind: " + kind);
  }
});
