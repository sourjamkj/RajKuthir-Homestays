import { test, after } from "node:test";
import assert from "node:assert/strict";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL, so `pnpm test` still runs anywhere.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("moving a misfiled ID and holding unread photos (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  const { ownTestDatabase } = await import("./dbtest-schema");
  const { pool } = await ownTestDatabase(url, "id_move_test");
  const { moveDocumentToGuest } = await import("./guest-onboarding-repo");
  const { ensureGuestDocumentSlots, slotsForBooking } = await import("./guest-id-slots");
  const { ensureWaInboundTables } = await import("./wa-webhook");
  const { holdUnreadImage, releaseWaitingImage, waitingImages } = await import("./wa-id-intake");
  await ensureGuestDocumentSlots();
  await ensureWaInboundTables();
  after(async () => {
    await pool.end();
  });

  test("a file moves to a new guest and the stay counts as covered", async () => {
    const booking = (await pool.query("INSERT INTO bookings (id, guests, check_in, check_out, source, status) VALUES (gen_random_uuid(), 2, current_date + 1, current_date + 2, 'direct', 'confirmed') RETURNING id")).rows[0].id;
    const ids: string[] = [];
    for (const name of ["Asha Sen", "Ravi Sen"]) {
      const id = (await pool.query("INSERT INTO guest_documents (id, booking_id, guest_id, document_type, status) VALUES (gen_random_uuid(), $1, gen_random_uuid(), 'x', 'verified') RETURNING id", [booking])).rows[0].id;
      await pool.query("INSERT INTO guest_document_slots (document_id, booking_id, slot, guest_name, guest_age, id_type, side) VALUES ($1, $2, 1, $3, 'adult', 'passport', 'Photo page')", [id, booking, name]);
      ids.push(id);
    }
    const out = await moveDocumentToGuest(booking, ids[1]!, null, "Ravi Sen");
    assert.deepEqual(out, { ok: true, slot: 2, guestName: "Ravi Sen", stayVerified: true });
    assert.deepEqual((await slotsForBooking(booking)).map((r) => [r.slot, r.guestName]), [[1, "Asha Sen"], [2, "Ravi Sen"]]);
  });

  test("a held photo waits until it is released", async () => {
    await pool.query("INSERT INTO wa_inbound_messages (wa_id, phone, msg_type, payload) VALUES ('w1', '919999900001', 'image', '{\"image\":{\"id\":\"m1\"}}')");
    await holdUnreadImage("919999900001", "w1");
    assert.deepEqual((await waitingImages()).map((r) => r.waId), ["w1"]);
    await releaseWaitingImage("w1");
    assert.equal((await waitingImages()).length, 0);
  });

  test("the connector's tools register, and an unknown chat file is refused", async () => {
    const { buildMcpServer } = await import("./mcp-tools");
    const { recheckChatImage } = await import("./wa-id-intake");
    assert.ok(buildMcpServer());
    assert.equal((await recheckChatImage("nope")).ok, false);
  });
}
