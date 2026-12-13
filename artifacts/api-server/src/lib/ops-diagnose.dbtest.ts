import { test, after } from "node:test";
import assert from "node:assert/strict";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("ops diagnose (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  process.env["DATABASE_URL"] = url;
  const { pool } = await import("@workspace/db");
  const { REVIEWS_MIGRATION_SQL } = await import("./reviews-migrate");
  const { diagnose } = await import("./ops-diagnose");

  await pool.query(REVIEWS_MIGRATION_SQL);
  await pool.query(`ALTER TYPE message_kind ADD VALUE IF NOT EXISTS 'verification_reminder'`);
  await pool.query("CREATE TABLE IF NOT EXISTS guest_onboarding (booking_id uuid, status text)");
  after(() => pool.end());

  test("explains each overdue or failed message without guest data", async () => {
    await pool.query("DELETE FROM whatsapp_messages");
    await pool.query(
      `INSERT INTO whatsapp_messages (booking_id, kind, status, to_phone, template_name, template_params, preview, send_after, error, attempts)
       VALUES (gen_random_uuid(), 'verification_reminder', 'pending', '', 't', '["Guest Name"]', 'Hello Guest Name', now() - interval '20 minutes', NULL, 0),
              (gen_random_uuid(), 'checkout_today', 'failed', '919999900001', 't', '[]', 'Bye', now() - interval '1 hour', 'Meta said no for 919999900001', 6),
              (gen_random_uuid(), 'checkout_today', 'pending', '919999900002', 't', '[]', 'Later', now() + interval '1 day', NULL, 0)`,
    );
    const d = await diagnose();
    assert.ok(!("error" in d.outbox), JSON.stringify(d.outbox));
    const items = (d.outbox as { needsAttention: { kind: string; why: string }[] }).needsAttention;
    assert.equal(items.length, 2, "the future message is not listed");
    assert.match(items.find((m) => m.kind === "verification_reminder")!.why, /No phone number/);
    assert.match(items.find((m) => m.kind === "checkout_today")!.why, /Failed after 6/);
    const text = JSON.stringify(d);
    assert.doesNotMatch(text, /919999900001|919999900002|Guest Name|Hello|booking_id|to_phone/);
  });
}
