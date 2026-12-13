import { test, after } from "node:test";
import assert from "node:assert/strict";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL, so `pnpm test` still runs anywhere.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("outbox lease (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  process.env["DATABASE_URL"] = url;
  const { pool } = await import("@workspace/db");
  const { REVIEWS_MIGRATION_SQL } = await import("./reviews-migrate");
  const repo = await import("./notifications-repo");

  await pool.query(REVIEWS_MIGRATION_SQL);
  // The boot migration creates the enum with the original kinds; the app adds the rest at startup.
  for (const kind of ["checkin_welcome", "verification_reminder", "booking_received", "checkin_deposit", "deposit_refunded", "owner_new_booking"]) {
    await pool.query(`ALTER TYPE message_kind ADD VALUE IF NOT EXISTS '${kind}'`);
  }
  // claimDueMessages gates on the ID check; an empty table is enough for these tests.
  await pool.query("CREATE TABLE IF NOT EXISTS guest_onboarding (booking_id uuid, status text)");
  after(() => pool.end());

  const queue = async (to = "919999900001", kind = "checkout_today") => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO whatsapp_messages (booking_id, kind, status, to_phone, template_name, template_params, preview, send_after)
       VALUES (gen_random_uuid(), $1, 'pending', $2, 't', '[]', 'p', now() - interval '1 minute') RETURNING id`,
      [kind, to],
    );
    return rows[0]!.id;
  };
  const row = async (id: string) =>
    (await pool.query("SELECT status, claim_token, last_attempt_at, error FROM whatsapp_messages WHERE id = $1", [id])).rows[0];
  const expireLease = (id: string) =>
    pool.query("UPDATE whatsapp_messages SET claimed_until = now() - interval '1 second' WHERE id = $1", [id]);
  const reset = () => pool.query("DELETE FROM whatsapp_messages");

  test("two drains at once get different messages", async () => {
    await reset();
    for (let i = 0; i < 6; i += 1) await queue();
    const [a, b] = await Promise.all([repo.claimDueMessages(4), repo.claimDueMessages(4)]);
    const ids = [...a, ...b].map((m) => m.id);
    assert.equal(ids.length, 6);
    assert.equal(new Set(ids).size, 6);
  });

  test("a claimed message is not handed out again until its lease ends", async () => {
    await reset();
    const id = await queue();
    assert.equal((await repo.claimDueMessages(5)).length, 1);
    assert.equal((await repo.claimDueMessages(5)).length, 0);
    await expireLease(id);
    assert.equal((await repo.claimDueMessages(5)).length, 1);
  });

  test("a crash before the send attempt resends exactly once", async () => {
    await reset();
    const id = await queue();
    await repo.claimDueMessages(5);
    await expireLease(id); // process died after claiming, before contacting Meta
    assert.equal(await repo.failUnknownOutcomes(), 0);
    const again = await repo.claimDueMessages(5);
    assert.equal(again.length, 1);
    assert.equal(await repo.markAttempt(id, again[0]!.claimToken), true);
    await repo.markSent(id, "wamid.1", again[0]!.claimToken);
    assert.equal((await row(id)).status, "sent");
    assert.equal((await repo.claimDueMessages(5)).length, 0);
  });

  test("a crash after the send attempt is never resent, it is failed for a human", async () => {
    await reset();
    const id = await queue();
    const [m] = await repo.claimDueMessages(5);
    assert.equal(await repo.markAttempt(id, m!.claimToken), true);
    await expireLease(id); // process died while Meta may have accepted it
    assert.equal(await repo.failUnknownOutcomes(), 1);
    const r = await row(id);
    assert.equal(r.status, "failed");
    assert.match(r.error, /Outcome unknown/);
    assert.equal((await repo.claimDueMessages(5)).length, 0);
  });

  test("a stale token cannot record a result, and a lost lease cannot start a send", async () => {
    await reset();
    const id = await queue();
    const [first] = await repo.claimDueMessages(5);
    await expireLease(id);
    const [second] = await repo.claimDueMessages(5);
    await repo.markSent(id, "wamid.stale", first!.claimToken);
    assert.equal((await row(id)).status, "pending");
    assert.equal(await repo.markAttempt(id, first!.claimToken), false);
    assert.equal(await repo.markAttempt(id, second!.claimToken), true);
  });

  test("a message with nobody to send to is never claimed", async () => {
    await reset();
    await queue("", "verification_reminder");
    assert.equal((await repo.claimDueMessages(5)).length, 0);
  });
}
