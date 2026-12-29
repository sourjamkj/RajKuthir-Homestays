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
  for (const kind of ["checkin_welcome", "verification_reminder", "booking_received", "checkin_deposit", "deposit_refunded", "owner_new_booking", "balance_due"]) {
    await pool.query(`ALTER TYPE message_kind ADD VALUE IF NOT EXISTS '${kind}'`);
  }
  // claimDueMessages gates on the ID check; an empty table is enough for these tests.
  await pool.query("CREATE TABLE IF NOT EXISTS guest_onboarding (booking_id uuid, status text)");
  // The welcome waits for a paid deposit, so the claim and overdue queries read the deposit tables
  // (which reference bookings; a bare table is enough here).
  await pool.query("CREATE TABLE IF NOT EXISTS bookings (id uuid PRIMARY KEY DEFAULT gen_random_uuid())");
  assert.ok(await (await import("./deposit-repo")).ensureDepositsTable());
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

  test("the confirmation PDF waits for a verified ID", async () => {
    await reset();
    await pool.query("DELETE FROM outbox_circuit");
    await queue("919999900009", "booking_confirmed");
    assert.equal((await repo.claimDueMessages(5)).length, 0, "waits for the ID check");
    const overdue = await pool.query<{ n: string }>(repo.overdueOutboxSql(false));
    assert.equal(overdue.rows[0]!.n, "0", "waiting on its ID is not a stuck outbox");
    // The confirmation claims no verification, so it goes at payment.
    assert.equal((await repo.claimDueMessages(5, new Date(), false, false, false)).length, 1, "goes at once with the v2 templates");
  });

  test("an open circuit holds its messages, alerts once, and lets go when it ends", async () => {
    await reset();
    await pool.query("DELETE FROM outbox_circuit");
    const welcome = await queue("919999900002", "checkin_welcome");
    const checkout = await queue("919999900003", "checkout_today");
    assert.equal(await repo.openCircuit("kind:checkout_today", 60_000, "template paused"), true);
    assert.equal(await repo.openCircuit("kind:checkout_today", 60_000, "template paused"), false); // already open: no second alert
    const got = (await repo.claimDueMessages(5)).map((m) => m.id);
    assert.deepEqual(got, [welcome]);
    await pool.query("UPDATE outbox_circuit SET open_until = now() - interval '1 second'");
    assert.deepEqual((await repo.claimDueMessages(5)).map((m) => m.id), [checkout]);
    assert.equal(await repo.openCircuit("global", 60_000, "token expired"), true);
    await pool.query("UPDATE whatsapp_messages SET claimed_until = null");
    assert.equal((await repo.claimDueMessages(5)).length, 0);
  });

  test("a retry waits out its delay, and a cancelled review leaves no failure behind", async () => {
    await reset();
    await pool.query("DELETE FROM outbox_circuit");
    const id = await queue();
    const [m] = await repo.claimDueMessages(5);
    await repo.markFailed(id, "Will retry: HTTP 503", true, 0, 6, m!.claimToken, 120_000);
    const r = await pool.query("SELECT status, attempts, send_after > now() + interval '90 seconds' AS later FROM whatsapp_messages WHERE id = $1", [id]);
    assert.deepEqual(r.rows[0], { status: "pending", attempts: 1, later: true });
    assert.equal((await repo.claimDueMessages(5)).length, 0);

    const review = await queue("919999900004", "review_request");
    const [rv] = await repo.claimDueMessages(5);
    await repo.cancelWithReason(review, "Not sent: guest opted out", rv!.claimToken);
    assert.equal((await row(review)).status, "cancelled");
  });

  test("retry works on a failed or undelivered message only, and cancel never touches a sent one", async () => {
    await reset();
    const failed = await queue();
    await pool.query("UPDATE whatsapp_messages SET status = 'failed', error = 'x' WHERE id = $1", [failed]);
    assert.equal((await repo.retryMessage(failed))?.status, "pending");
    assert.equal(await repo.retryMessage(failed), null); // already pending: a second tap does nothing

    const sent = await queue();
    await pool.query("UPDATE whatsapp_messages SET status = 'sent', provider_message_id = 'w' WHERE id = $1", [sent]);
    assert.equal(await repo.retryMessage(sent), null); // delivered as far as we know: never resent
    assert.equal(await repo.setMessageStatus(sent, "cancelled"), null);
    assert.equal((await row(sent)).status, "sent");

    await pool.query("UPDATE whatsapp_messages SET delivery_status = 'failed' WHERE id = $1", [sent]);
    const again = await repo.retryMessage(sent);
    assert.equal(again?.status, "pending");
    assert.equal(again?.providerMessageId, null);
  });

  test("a paused message or booking is never claimed, and a refresh keeps owner edits", async () => {
    await reset();
    const id = await queue();
    assert.equal((await repo.setPaused(id, true))?.status, "pending");
    assert.equal((await repo.claimDueMessages(5)).length, 0);
    await repo.setPaused(id, false);
    assert.equal((await repo.claimDueMessages(5)).length, 1);

    await reset();
    const bookingId = (await pool.query("SELECT gen_random_uuid() AS id")).rows[0].id as string;
    const input = { bookingId, kind: "checkout_today" as const, toPhone: "919999900009", templateName: "t", templateParams: ["old"], preview: "p old", sendAfter: new Date(Date.now() + 3_600_000), status: "pending" as const };
    assert.equal(await repo.queueMessage(input), true);
    assert.equal(await repo.queueMessage({ ...input, templateParams: ["new"], preview: "p new" }), false);
    const refreshed = (await pool.query("SELECT template_params, preview FROM whatsapp_messages WHERE booking_id = $1", [bookingId])).rows[0];
    assert.deepEqual(refreshed, { template_params: ["new"], preview: "p new" }); // moved dates reach the queued reminder

    const [{ id: mid }] = (await pool.query("SELECT id FROM whatsapp_messages WHERE booking_id = $1", [bookingId])).rows;
    const later = new Date(Date.now() + 7_200_000);
    assert.ok(await repo.rescheduleMessage(mid, later));
    await repo.queueMessage({ ...input, templateParams: ["newer"], preview: "p newer" }); // scheduler pass after the owner edited
    const kept = (await pool.query("SELECT template_params, send_after FROM whatsapp_messages WHERE id = $1", [mid])).rows[0];
    assert.deepEqual(kept.template_params, ["new"]);
    assert.equal(kept.send_after.getTime(), later.getTime());

    await pool.query("UPDATE whatsapp_messages SET send_after = now() - interval '1 minute', owner_edited_at = null");
    await repo.setBookingPaused(bookingId, true, "calling the guest");
    assert.equal((await repo.claimDueMessages(5)).length, 0);
    await repo.setBookingPaused(bookingId, false);
    assert.equal((await repo.claimDueMessages(5)).length, 1);
  });
  test("the 2-minute sweep never pushes a queued ID reminder out of reach", async () => {
    await reset();
    const bookingId = (await pool.query<{ id: string }>("SELECT gen_random_uuid() AS id")).rows[0]!.id;
    const msg = (sendAfter: Date, kind: "verification_reminder" | "checkout_today" = "verification_reminder") => ({
      bookingId, kind, toPhone: "919999900009", templateName: "t", templateParams: [], preview: "p", sendAfter, status: "pending" as const,
    });
    const first = new Date(Date.now() - 60_000);
    await repo.queueMessage(msg(first));
    // What every sweep does: "now + 1 minute" again.
    await repo.queueMessage(msg(new Date(Date.now() + 60_000)));
    const row = (await pool.query("SELECT send_after FROM whatsapp_messages WHERE booking_id = $1 AND kind = 'verification_reminder'", [bookingId])).rows[0];
    assert.equal(new Date(row.send_after).getTime(), first.getTime());
    assert.equal((await repo.claimDueMessages(5)).length, 1, "due, so the drain picks it up");

    // Other kinds still follow a changed time (e.g. new dates).
    const later = new Date(Date.now() + 3_600_000);
    await repo.queueMessage(msg(new Date(Date.now() - 60_000), "checkout_today"));
    await repo.queueMessage(msg(later, "checkout_today"));
    const other = (await pool.query("SELECT send_after FROM whatsapp_messages WHERE booking_id = $1 AND kind = 'checkout_today'", [bookingId])).rows[0];
    assert.equal(new Date(other.send_after).getTime(), later.getTime());
  });
  test("the stuck-outbox alert counts only messages the drain would send", async () => {
    await reset();
    await pool.query("DELETE FROM booking_message_pauses");
    const overdue = async () => Number((await pool.query<{ n: string }>(repo.overdueOutboxSql())).rows[0]!.n);
    const due = (to: string, kind = "checkout_today") => pool.query<{ id: string }>(
      `INSERT INTO whatsapp_messages (booking_id, kind, status, to_phone, template_name, template_params, preview, send_after)
       VALUES (gen_random_uuid(), $1, 'pending', $2, 't', '[]', 'p', now() - interval '20 minutes') RETURNING id`,
      [kind, to],
    );
    // An ID reminder queued before the guest's number is known waits on purpose.
    await due("", "verification_reminder");
    assert.equal(await overdue(), 0);
    const { rows } = await due("919999900010");
    assert.equal(await overdue(), 1);
    await pool.query("UPDATE whatsapp_messages SET paused_at = now() WHERE id = $1", [rows[0]!.id]);
    assert.equal(await overdue(), 0);
  });
  test("takeover hold: waits while the owner writes, goes 1 hour after his last message", async () => {
    await reset();
    // Minimal shapes of the inbox tables (wa-webhook.ts owns the real ones).
    await pool.query("CREATE TABLE IF NOT EXISTS wa_conversations (phone text PRIMARY KEY, state text NOT NULL DEFAULT 'bot')");
    await pool.query("CREATE TABLE IF NOT EXISTS wa_inbound_messages (phone text, direction text, payload jsonb, created_at timestamptz)");
    await pool.query("DELETE FROM wa_conversations; DELETE FROM wa_inbound_messages");
    const phone = "919999900020";
    const id = await queue(phone);
    await pool.query("INSERT INTO wa_conversations (phone, state) VALUES ($1, 'human')", [phone]);
    const ownerWrote = (ago: string) => pool.query(
      `INSERT INTO wa_inbound_messages (phone, direction, payload, created_at) VALUES ($1, 'outbound', '{"source":"owner_inbox"}', now() - $2::interval)`,
      [phone, ago],
    );
    const overdueHeld = async () => Number((await pool.query<{ n: string }>(repo.overdueOutboxSql(true))).rows[0]!.n);

    await ownerWrote("10 minutes");
    assert.equal((await repo.claimDueMessages(5, new Date(), false, false)).length, 1, "switch off: no hold");
    await expireLease(id);
    await pool.query("UPDATE whatsapp_messages SET send_after = now() - interval '20 minutes' WHERE id = $1", [id]);
    assert.equal((await repo.claimDueMessages(5, new Date(), false, true)).length, 0, "held while he writes");
    assert.equal(await overdueHeld(), 0, "a held message is not a stuck outbox");

    await pool.query("UPDATE whatsapp_messages SET owner_edited_at = now() WHERE id = $1", [id]);
    assert.equal((await repo.claimDueMessages(5, new Date(), false, true)).length, 1, "Send now overrides the hold");
    await expireLease(id);
    await pool.query("UPDATE whatsapp_messages SET owner_edited_at = null WHERE id = $1", [id]);

    await pool.query("DELETE FROM wa_inbound_messages");
    await ownerWrote("2 hours");
    assert.equal((await repo.claimDueMessages(5, new Date(), false, true)).length, 1, "released 1 hour after his last message");
  });

  test("review asks stop only for a guest who said STOP or was opted out by the owner, not the CRM default", async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS guest_contacts (phone text PRIMARY KEY, marketing_opt_out boolean NOT NULL DEFAULT false,
      marketing_consent_at timestamptz, marketing_consent_source text, note text, tags text, updated_at timestamptz NOT NULL DEFAULT now())`);
    await pool.query("DELETE FROM guest_contacts");
    await pool.query(`INSERT INTO guest_contacts (phone, marketing_opt_out, marketing_consent_source) VALUES
      ('9000000001', true, NULL), ('9000000002', true, 'whatsapp_stop'), ('9000000003', true, 'owner'), ('9000000004', false, 'owner')`);
    assert.equal(await repo.hasSaidStop("919000000001"), false, "CRM default: still asked");
    assert.equal(await repo.hasSaidStop("+91 90000 00002"), true, "sent STOP");
    assert.equal(await repo.hasSaidStop("919000000003"), true, "owner opted them out");
    assert.equal(await repo.hasSaidStop("919000000004"), false, "owner opted them in");
    assert.equal(await repo.hasSaidStop("919000000009"), false, "no contact row");
    assert.equal(await repo.hasOptedOutOfMarketing("919000000001"), true, "offers still need consent");
  });

  test("a stay's confirmation is handed out before an ID request queued days earlier", async () => {
    await reset();
    const id = await queue("919999900011", "verification_reminder");
    await pool.query("UPDATE whatsapp_messages SET send_after = now() - interval '5 days' WHERE id = $1", [id]);
    await queue("919999900011", "booking_confirmed");
    const kinds = (await repo.claimDueMessages(5, new Date(), false, false, false)).map((m) => m.kind);
    assert.deepEqual(kinds, ["booking_confirmed", "verification_reminder"]);
  });

  test("a refund notice that broke off is settled ten minutes later: went, sent by hand, or goes once more", async () => {
    await reset();
    // Earlier tests may have made a barer copy of the chat tables.
    await pool.query("DROP TABLE IF EXISTS wa_conversations, wa_inbound_messages CASCADE");
    await (await import("./wa-webhook")).ensureWaInboundTables();
    await pool.query("DELETE FROM wa_message_status_events");
    const broken = async (to: string, minutesAgo = 11, attempts = 1) => {
      const id = await queue(to, "deposit_refunded");
      await pool.query("UPDATE whatsapp_messages SET status = 'failed', attempts = $3, error = 'Outcome unknown: fetch failed. Check', updated_at = now() - $2 * interval '1 minute' WHERE id = $1", [id, minutesAgo, attempts]);
      return id;
    };
    const wamid = (phone: string) => `wamid.${Buffer.from(`\x1d\x04\x0c${phone}\x15\x02`).toString("base64")}`;
    const [went, byHand, lost, fresh, twice] = [await broken("919999900021"), await broken("919999900022"), await broken("919999900023"), await broken("919999900024", 5), await broken("919999900025", 11, 2)];
    // Meta reported a message to the first number that no recorded message claims.
    await pool.query("INSERT INTO wa_message_status_events (wa_id, status, status_at) VALUES ($1, 'sent', now() - interval '11 minutes')", [wamid("919999900021")]);
    await pool.query("INSERT INTO wa_inbound_messages (wa_id, phone, msg_type, body_text, payload, direction) VALUES ($1, '919999900022', 'text', 'We have refunded your deposit', '{\"source\":\"owner_inbox\"}', 'outbound')", [`h${Date.now()}`]);
    assert.deepEqual(await repo.settleUnknownRefundNotices(), { sent: 1, retried: 1, byHand: 1 });
    assert.equal((await row(went)).status, "sent");
    assert.equal((await row(byHand)).status, "cancelled");
    assert.equal((await row(lost)).status, "pending");
    assert.equal((await row(fresh)).status, "failed", "Meta's report may still come");
    assert.equal((await row(twice)).status, "failed", "a second unknown is the owner's");
  });
}
