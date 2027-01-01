import { test, after } from "node:test";
import assert from "node:assert/strict";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL. No WhatsApp is configured, so nothing is sent.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("collab test stay (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  const { ownTestDatabase } = await import("./dbtest-schema");
  const { pool } = await ownTestDatabase(url, "test_stay_collab_test");
  process.env["COLLAB_MESSAGES"] = "on";
  const { ensureCouponTables, collabStayOf } = await import("./coupons-repo");
  const { startTestStay, endTestStay, sendTestPostsNote } = await import("./test-stays");
  const { scheduleForBooking } = await import("./notifications");
  const { readTakenRanges } = await import("./book-pay-repo");
  const { db, bookings } = await import("@workspace/db");
  await ensureCouponTables();
  const { setOwnerSettingsState } = await import("./owner-settings-state");
  setOwnerSettingsState({ whatsappMode: "api", whatsappAutoSend: [] } as never);
  after(() => pool.end());

  test("a collab test stay is a real free-code stay with its ID still to upload, and blocks nothing", async () => {
    const out = await startTestStay({ phone: "+91 99999 00001", collab: true });
    assert.ok(out.ok && out.collab);
    assert.equal((await collabStayOf(out.reference))?.code, out.collab.code);
    const id = (await pool.query("SELECT status FROM guest_onboarding WHERE booking_id = $1", [out.bookingId])).rows[0];
    assert.notEqual(id.status, "verified");
    assert.deepEqual(await readTakenRanges(), []);

    const [booking] = await db.select().from(bookings);
    await scheduleForBooking(booking!);
    const { rows } = await pool.query<{ kind: string; to_phone: string }>("SELECT kind::text, to_phone FROM whatsapp_messages WHERE booking_id = $1", [out.bookingId]);
    const to = new Map(rows.map((r) => [r.kind, r.to_phone]));
    assert.ok(to.has("verification_reminder") && to.has("collab_welcome"), [...to.keys()].join());
    assert.ok(to.has("collab_deliverables"), "the posts note is queued from booking");
    // The owner's list on the code replaces the standard one, in the queued note too.
    const { setCouponPosts } = await import("./coupons-repo");
    const stay = await collabStayOf(out.reference);
    await setCouponPosts(stay!.couponId, "1 Reel; 1 carousel");
    assert.equal((await collabStayOf(out.reference))?.deliverablesNote, "1 Reel; 1 carousel");
    await scheduleForBooking(booking!);
    const queued = await pool.query<{ preview: string }>("SELECT preview FROM whatsapp_messages WHERE booking_id = $1 AND kind = 'collab_deliverables'", [out.bookingId]);
    assert.match(queued.rows[0]!.preview, /1 Reel; 1 carousel/);
    assert.equal(new Set(to.values()).size, 1, "every note goes to the number given");
    // Either wording can be sent on demand. No WhatsApp is configured here, so it is queued, not delivered.
    const note = async () => (await pool.query<{ preview: string }>("SELECT preview FROM whatsapp_messages WHERE booking_id = $1 AND kind = 'collab_deliverables'", [out.bookingId])).rows[0]!.preview;
    assert.deepEqual((await sendTestPostsNote("pre_arrival") as { error?: string }).error, undefined);
    assert.match(await note(), /reply to confirm/);
    assert.ok((await sendTestPostsNote("check_out")).ok);
    assert.doesNotMatch(await note(), /reply to confirm/);
    assert.ok((await endTestStay()).ok);
  });

  test("a normal test stay goes to the number given, for two, with the IDs still to upload", async () => {
    const out = await startTestStay({ phone: "+91 99999 00002" });
    assert.ok(out.ok && !out.collab);
    assert.equal(out.phone, "+91 99999 00002");
    const id = (await pool.query("SELECT status FROM guest_onboarding WHERE booking_id = $1", [out.bookingId])).rows[0];
    assert.notEqual(id.status, "verified");
    const stay = (await pool.query("SELECT guest_name, guests FROM bookings WHERE id = $1", [out.bookingId])).rows[0];
    assert.deepEqual(stay, { guest_name: "Sourja Mukherjee", guests: 2 });
    assert.ok((await endTestStay()).ok);
  });

  test("the owner books a creator: preview saves nothing, apply confirms on a one-use code", async () => {
    const { createCollabBooking } = await import("../routes/book");
    const day = (n: number) => new Date(Date.now() + n * 86_400_000 + 330 * 60_000).toISOString().slice(0, 10);
    const input = { name: "Asha Creator", phone: "+91 99999 00003", checkIn: day(40), checkOut: day(42), adults: 2, children: 0, pets: 0, posts: "1 Reel", cafeDinner: true };
    const codes = async () => (await pool.query("SELECT count(*)::int AS n FROM coupons")).rows[0].n;
    const before = await codes();
    const dry = await createCollabBooking(input, false);
    assert.ok(dry.ok && !dry.saved, JSON.stringify(dry));
    assert.equal(await codes(), before);
    const made = await createCollabBooking(input, true);
    assert.ok(made.ok && made.saved, JSON.stringify(made));
    assert.equal((await collabStayOf(made.reference))?.deliverablesNote, "1 Reel");
    const again = await createCollabBooking({ ...input, name: "Ravi Other", phone: "+91 99999 00004" }, true);
    assert.ok(!again.ok, "the dates are taken now");
  });
}
