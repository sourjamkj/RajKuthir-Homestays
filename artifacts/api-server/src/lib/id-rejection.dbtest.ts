import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL, so `pnpm test` still runs anywhere.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("ID rejection messages (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  Object.assign(process.env, {
    WHATSAPP_ENABLED: "true", WHATSAPP_PHONE_NUMBER_ID: "1", WHATSAPP_ACCESS_TOKEN: "test", ANTHROPIC_API_KEY: "test",
    MAIL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  });
  delete process.env["WHATSAPP_ID_REJECTED_TEMPLATE"];
  delete process.env["GEMINI_API_KEY"];

  const { ownTestDatabase } = await import("./dbtest-schema");
  const { pool } = await ownTestDatabase(url, "id_rejection_test");

  const { checkUploadedIds } = await import("./id-check");
  const { createOrRefreshOnboarding, findOnboarding } = await import("./guest-onboarding-repo");
  const { ensureGuestDocumentSlots } = await import("./guest-id-slots");
  const { ensureWaInboundTables } = await import("./wa-webhook");
  const { runNotifications } = await import("./notifications");
  const { setOwnerSettingsState } = await import("./owner-settings-state");
  const { NEWEST_NAMES, NO_REPLY_NAMES } = await import("./templates-v2");
  const NEWER = new Set([...Object.values(NO_REPLY_NAMES), ...Object.values(NEWEST_NAMES)]);
  setOwnerSettingsState({ whatsappMode: "api", whatsappAutoSend: ["verification_reminder"] } as never);
  await ensureGuestDocumentSlots();
  await ensureWaInboundTables();

  /** What Claude says of the next upload, and what Meta was asked to send. */
  let readable = false;
  let metaRefuses = false;
  let v3Approved = false;
  let newerRefusal = 132001;
  const refusedNames = new Set<string>();
  let sent: Array<Record<string, any>> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const target = String(input instanceof Request ? input.url : input);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (target.includes("anthropic.com")) {
      const count = (JSON.stringify(body.messages).match(/File \d+: should be/g) ?? []).length;
      const files = Array.from({ length: count }, (_, i) => ({ index: i + 1, isIdentityDocument: true, matchesExpected: true, readable, allCornersVisible: true, nameMatches: "yes", expired: "no" }));
      return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ files }) }] });
    }
    if (target.includes("graph.facebook.com") && body.messaging_product) {
      if (metaRefuses) return Response.json({ error: { message: "Recipient not on WhatsApp", code: 131026 } }, { status: 400 });
      // A version without the old buttons that Meta hasn't approved is "not found": the approved one must follow.
      if ((!v3Approved && NEWER.has(String(body.template?.name))) || refusedNames.has(String(body.template?.name))) return Response.json({ error: { message: "template not usable", code: newerRefusal } }, { status: 400 });
      sent.push(body);
      return Response.json({ messages: [{ id: `wamid.${Math.random()}` }] });
    }
    throw new Error("no network in tests");
  }) as typeof fetch;
  after(async () => {
    globalThis.fetch = realFetch;
    await pool.end();
  });

  const PHONE = "919999900050";
  let bookingId = "";
  let token = "";
  const day = (n: number) => new Date(Date.now() + n * 86_400_000 + 330 * 60_000).toISOString().slice(0, 10);

  beforeEach(async () => {
    readable = false;
    metaRefuses = false;
    v3Approved = false;
    newerRefusal = 132001;
    refusedNames.clear();
    sent = [];
    await pool.query("TRUNCATE bookings, guest_onboarding, guest_documents, guest_document_slots, whatsapp_messages, wa_inbound_messages, wa_conversations, owner_alerts CASCADE").catch(async () => {
      // owner_alerts appears with the first alert
      await pool.query("TRUNCATE bookings, guest_onboarding, guest_documents, guest_document_slots, whatsapp_messages, wa_inbound_messages, wa_conversations CASCADE");
    });
    // Ten days out: outside every ID reminder slot, so a send here is never the ordinary schedule.
    bookingId = (await pool.query(
      `INSERT INTO bookings (source, status, check_in, check_out, guest_name, guest_phone, guests) VALUES ('bookingCom', 'confirmed', $1, $2, 'Asha Roy', $3, 2) RETURNING id`,
      [day(10), day(12), PHONE],
    )).rows[0].id;
    token = (await createOrRefreshOnboarding(bookingId))!.token;
    // The ordinary ID request already went an hour ago.
    await pool.query(
      `INSERT INTO whatsapp_messages (booking_id, kind, status, to_phone, template_name, template_params, preview, send_after, sent_at, attempts)
       VALUES ($1, 'verification_reminder', 'cancelled', $2, 'rk_verification_reminder', '["Asha","2 Jan 2027"]', 'p', now() - interval '1 hour', now() - interval '1 hour', 1)`,
      [bookingId, PHONE],
    );
  });

  const upload = async (slot: number, via: "page" | "chat" = "page", side = "Back", batched = false) => {
    await pool.query("UPDATE guest_documents SET deleted_at = now() WHERE booking_id = $1 AND status = 'rejected'", [bookingId]);
    const id = (await pool.query(
      `INSERT INTO guest_documents (booking_id, document_type, source, original_filename, mime_type, file_data, status) VALUES ($1, 'Aadhaar', 'upload', 'id.jpg', 'image/jpeg', $2, 'submitted') RETURNING id`,
      [bookingId, Buffer.from("photo")],
    )).rows[0].id;
    await pool.query("INSERT INTO guest_document_slots VALUES ($1, $2, $3, $4, 'adult', 'aadhaar', $5)", [id, bookingId, slot, `Guest ${slot} Name`, side]);
    await pool.query("UPDATE guest_onboarding SET status = 'submitted' WHERE booking_id = $1", [bookingId]);
    const before = (await alerts()).length;
    await checkUploadedIds(bookingId, [slot], via, batched);
    for (let i = 0; i < 200 && (await alerts()).length === before; i += 1) await new Promise((r) => setTimeout(r, 25));
    return (await alerts()).at(-1)!.body as string;
  };
  const alerts = async () => (await pool.query("SELECT body FROM owner_alerts WHERE title LIKE 'Claude%' ORDER BY created_at").catch(() => ({ rows: [] }))).rows;
  const guestWrote = () => pool.query("INSERT INTO wa_conversations (phone, last_inbound_at) VALUES ($1, now()) ON CONFLICT (phone) DO UPDATE SET last_inbound_at = now()", [PHONE]);
  const reminder = async () => (await pool.query("SELECT status, error FROM whatsapp_messages WHERE booking_id = $1 AND kind = 'verification_reminder'", [bookingId])).rows[0];

  test("window open: the reason and the same link go at once, and the open page keeps working", async () => {
    await guestWrote();
    // Half an hour of upload time left: a new link here would end the page the guest has open.
    await pool.query("UPDATE guest_onboarding SET verification_deadline = now() + interval '30 minutes' WHERE booking_id = $1", [bookingId]);
    const alert = await upload(2);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.type, "interactive");
    assert.match(sent[0]!.interactive.body.text, /\*Guest 2 \(Guest 2 Name\):\* The back is blurred or too dark to read\./);
    assert.match(sent[0]!.interactive.body.text, /still need an ID for 1 more guest\./);
    assert.ok(sent[0]!.interactive.action.parameters.url.endsWith(`/pre-arrival#${token}`));
    const open = await findOnboarding(token);
    assert.ok(open, "the link the guest has still opens");
    assert.ok(open.onboarding.verificationDeadline.getTime() > Date.now() + 11 * 3_600_000, "with time to use it");
    assert.match(alert, /The guest got the reason and the upload link on WhatsApp\.$/);
  });

  test("window closed: the approved ID reminder carries the link until rk_id_rejected is approved", async () => {
    assert.match(await upload(2), /without the reason; the page it opens shows it\.$/);
    assert.equal(sent[0]!.template.name, "rk_id_reminder_v2");
    assert.equal(sent[0]!.template.components.at(-1).parameters[0].text, token);
    await pool.query("DELETE FROM wa_inbound_messages");
    process.env["WHATSAPP_ID_REJECTED_TEMPLATE"] = "rk_id_rejected";
    try {
      assert.match(await upload(2), /The guest got the reason and the upload link on WhatsApp\.$/);
    } finally {
      delete process.env["WHATSAPP_ID_REJECTED_TEMPLATE"];
    }
    assert.equal(sent[1]!.template.name, "rk_id_rejected");
    assert.match(sent[1]!.template.components[0].parameters[2].text, /^Guest 2 \(Guest 2 Name\): The back is blurred/);
  });

  test("three rejections in minutes on the page make two messages, and none once it is fixed", async () => {
    await guestWrote();
    await upload(2);
    assert.match(await upload(2), /next WhatsApp goes after .* The upload page shows them the reason\.$/);
    await upload(2);
    assert.equal(sent.length, 1, "the second and third wait");
    // The gap passes.
    await pool.query("UPDATE whatsapp_messages SET send_after = now() - interval '1 second' WHERE booking_id = $1 AND kind = 'verification_reminder'", [bookingId]);
    await runNotifications();
    assert.equal(sent.length, 2, "one message for both");
    await pool.query("UPDATE whatsapp_messages SET send_after = now() - interval '1 second', status = 'pending' WHERE booking_id = $1 AND kind = 'verification_reminder'", [bookingId]);
    await runNotifications();
    assert.equal(sent.length, 2, "told once; after that only the ordinary reminder slots");

    await upload(2);
    assert.deepEqual(await reminder(), { status: "pending", error: null });
    readable = true;
    await upload(2);
    await upload(1);
    await runNotifications();
    assert.equal(sent.filter((m) => m.type === "interactive").length, 2, "every ID verified: nothing more is sent about it");
  });

  test("a worse later photo never takes away an ID already accepted", async () => {
    await pool.query("UPDATE bookings SET guests = 1 WHERE id = $1", [bookingId]);
    readable = true;
    await upload(1, "chat", "Front");
    await upload(1, "chat", "Back");
    sent = [];
    readable = false;
    await upload(1, "chat", "Back");
    const live = (await pool.query("SELECT status::text FROM guest_documents WHERE booking_id = $1 AND deleted_at IS NULL", [bookingId])).rows;
    assert.deepEqual(live.map((r) => r.status), ["verified", "verified"]);
    assert.equal(sent.length, 0);
  });

  test("photos sent together in the chat are answered once, after the last one", async () => {
    await guestWrote();
    await upload(1, "chat", "Back", true);
    await upload(2, "chat", "Back", true);
    assert.equal(sent.length, 0);
    const { replyToIdBatch } = await import("./wa-id-batch");
    await replyToIdBatch(PHONE, bookingId);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.interactive.body.text, /needs? a new photo/);
  });

  test("in the chat, where no page shows the reason, a retake minutes later is answered", async () => {
    await guestWrote();
    await upload(2, "chat");
    await pool.query("UPDATE wa_inbound_messages SET created_at = now() - interval '2 minutes'");
    await upload(2, "chat");
    assert.equal(sent.length, 2);
  });

  test("an ID that passes while another guest has none keeps to the reminder schedule, and the alert says so", async () => {
    readable = true;
    const alert = await upload(1);
    assert.equal(sent.length, 0);
    assert.match(alert, /IDs are still missing\. The next ID reminder goes /);
  });

  test("the first ID request has its own words, and the reminder goes until Meta approves them", async () => {
    const first = () => pool.query("UPDATE whatsapp_messages SET status = 'pending', sent_at = NULL, attempts = 0, send_after = now() - interval '1 second' WHERE booking_id = $1 AND kind = 'verification_reminder'", [bookingId]);
    await first();
    await runNotifications();
    assert.equal(sent.at(-1)!.template.name, "rk_id_request_v1");
    const copy = (await pool.query("SELECT body_text FROM wa_inbound_messages WHERE direction = 'outbound' ORDER BY created_at DESC LIMIT 1")).rows[0];
    assert.match(copy.body_text, /please add a photo ID/);

    sent = [];
    refusedNames.add("rk_id_request_v1");
    await first();
    await runNotifications();
    assert.deepEqual(sent.map((b) => b.template.name), ["rk_id_reminder_v2"]);
  });

  test("a confirmation PDF that cannot go still tells the guest they are booked, once", async () => {
    // An OTA stay with no total: the PDF is refused for the missing detail.
    const queue = () => pool.query(
      `INSERT INTO whatsapp_messages (booking_id, kind, status, to_phone, template_name, template_params, preview, send_after)
       VALUES ($1, 'booking_confirmed', 'pending', $2, 'rk_booking_confirmation_pdf', '[]', 'p', now() - interval '1 second')
       ON CONFLICT (booking_id, kind) DO UPDATE SET status = 'pending', attempts = 0, send_after = excluded.send_after`,
      [bookingId, PHONE],
    );
    await queue();
    await runNotifications();
    await queue();
    await runNotifications();
    assert.deepEqual(sent.filter((b) => String(b.template?.name).startsWith("rk_booking_received")).map((b) => b.template.name), ["rk_booking_received_v2"]);
  });

  test("a refused send is reported as not sent", async () => {
    metaRefuses = true;
    assert.match(await upload(2), /WhatsApp did not go: Recipient not on WhatsApp\. The upload page shows them the reason\.$/);
  });

  test("a Reject pressed in the console sends nothing by itself", async () => {
    await guestWrote();
    const { rejectGuestDocuments } = await import("./guest-onboarding-repo");
    await upload(2);
    sent = [];
    await pool.query("UPDATE guest_documents SET status = 'submitted', deleted_at = NULL WHERE booking_id = $1", [bookingId]);
    await pool.query("DELETE FROM wa_inbound_messages");
    await rejectGuestDocuments(bookingId, "The photo is blurred", "admin", 2);
    await pool.query("UPDATE whatsapp_messages SET send_after = now() - interval '1 second', status = 'pending' WHERE booking_id = $1 AND kind = 'verification_reminder'", [bookingId]);
    await runNotifications();
    assert.equal(sent.length, 0);
  });

  /** A file on the stay as it was left by an earlier upload. */
  const onFile = async (slot: number, side: string, status: string) => {
    const id = (await pool.query(
      `INSERT INTO guest_documents (booking_id, document_type, source, original_filename, mime_type, file_data, status, verified_by) VALUES ($1, 'Aadhaar', 'upload', 'id.jpg', 'image/jpeg', $2, $3, 'claude') RETURNING id`,
      [bookingId, Buffer.from("photo"), status],
    )).rows[0].id;
    await pool.query("INSERT INTO guest_document_slots VALUES ($1, $2, $3, $4, 'adult', 'aadhaar', $5)", [id, bookingId, slot, `Guest ${slot} Name`, side]);
  };
  /** Both sides accepted: a front alone no longer counts as a guest's whole ID. */
  const whole = async (slot: number) => { await onFile(slot, "Front", "verified"); await onFile(slot, "Back", "verified"); };
  const live = async () => (await pool.query(
    `SELECT s.slot, s.side, d.status::text FROM guest_documents d JOIN guest_document_slots s ON s.document_id = d.id
      WHERE d.booking_id = $1 AND d.deleted_at IS NULL ORDER BY s.slot, s.side, d.status::text`, [bookingId])).rows.map((r) => `${r.slot} ${r.side} ${r.status}`);
  const stayStatus = async () => (await pool.query("SELECT status::text FROM guest_onboarding WHERE booking_id = $1", [bookingId])).rows[0].status;

  test("IDs resent in the chat replace the rejected ones, and the stay is verified once all are in", async () => {
    readable = true;
    await whole(1);
    await onFile(2, "Front", "rejected");
    await onFile(2, "Back", "rejected");
    await onFile(2, "Front", "submitted");
    await checkUploadedIds(bookingId, [2], "chat");
    assert.deepEqual(await live(), ["1 Back verified", "1 Front verified", "2 Back rejected", "2 Front verified"], "the back is still asked for");
    assert.notEqual(await stayStatus(), "verified");
    await onFile(2, "Back", "submitted");
    await checkUploadedIds(bookingId, [2], "chat");
    assert.deepEqual(await live(), ["1 Back verified", "1 Front verified", "2 Back verified", "2 Front verified"]);
    assert.equal(await stayStatus(), "verified");
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM guest_documents WHERE booking_id = $1 AND status = 'rejected' AND file_data IS NOT NULL", [bookingId]);
    assert.equal(rows[0].n, 2, "the rejected files stay on record");
  });

  test("a stay left behind asks only for the guest with no ID, and this runs once", async () => {
    const { clearReplacedRejectionsOnce, partyForPage } = await import("./guest-onboarding-repo");
    await pool.query("CREATE TABLE IF NOT EXISTS app_settings (key text PRIMARY KEY, value jsonb, updated_at timestamptz)");
    await pool.query("UPDATE bookings SET guests = 4 WHERE id = $1", [bookingId]);
    for (const slot of [1, 2, 3]) await whole(slot);
    await onFile(3, "Front", "rejected");
    await onFile(3, "Back", "rejected");
    await clearReplacedRejectionsOnce();
    assert.deepEqual(await live(), ["1 Back verified", "1 Front verified", "2 Back verified", "2 Front verified", "3 Back verified", "3 Front verified"]);
    const page = await partyForPage(bookingId);
    assert.deepEqual([page.accepted.map((g) => g.slot), page.rejected], [[1, 2, 3], []], "guest 4 is the only one asked for");
    assert.notEqual(await stayStatus(), "verified", "guest 4 has no ID");
    assert.equal(sent.length, 0);
    readable = true;
    await onFile(4, "Front", "submitted");
    await onFile(4, "Back", "submitted");
    await checkUploadedIds(bookingId, [4], "chat");
    assert.equal(await stayStatus(), "verified");
    await onFile(4, "Back", "rejected");
    await clearReplacedRejectionsOnce();
    assert.ok((await live()).includes("4 Back rejected"), "only once");
  });

  test("the page takes the guest it asks for again, though one side came in the chat", async () => {
    const { submitGuestOnboarding, partyForPage } = await import("./guest-onboarding-repo");
    await whole(1);
    await onFile(2, "Front", "verified");
    await onFile(2, "Back", "rejected");
    assert.deepEqual((await partyForPage(bookingId)).rejected.map((g) => g.slot), [2]);
    const result = await submitGuestOnboarding({
      token, fullName: "Asha Roy", phone: PHONE, documents: [],
      party: [{ slot: 2, name: "Guest 2 Name", age: "adult", idType: "aadhaar", foreign: false, files: [
        { side: "Front", documentType: "", mimeType: "image/png", dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGQEAAAKAARnd4kvAAAAAElFTkSuQmCC" },
        { side: "Back", documentType: "", mimeType: "image/png", dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYmICAAAQAAecKSGTAAAAAElFTkSuQmCC" },
      ] }],
    } as never);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(await live(), ["1 Back verified", "1 Front verified", "2 Back submitted", "2 Front submitted"]);
  });

  test("once Meta approves it, the template without the old buttons is the one sent", async () => {
    v3Approved = true;
    const { sendTemplate } = await import("./whatsapp-client");
    await sendTemplate({ to: PHONE, templateName: "rk_deposit_due_v2", params: ["Asha", "+91 1"], urlButtonParam: "x" });
    assert.deepEqual(sent.map((m) => m.template.name), ["rk_checkin_v4"]);

    sent = [];
    refusedNames.add("rk_checkin_v4");
    await sendTemplate({ to: PHONE, templateName: "rk_deposit_due_v2", params: ["Asha", "+91 1"], urlButtonParam: "x" });
    assert.deepEqual(sent.map((m) => m.template.name), ["rk_checkin_v3"]);
  });

  test("a newer template holding other variables at Meta falls back to the approved one", async () => {
    newerRefusal = 132000;
    const { sendTemplate } = await import("./whatsapp-client");
    const result = await sendTemplate({ to: PHONE, templateName: "rk_deposit_refunded", params: ["Asha", "rfnd_1"] });
    assert.equal(result.ok, true);
    assert.deepEqual(sent.map((m) => m.template.name), ["rk_deposit_refunded_v2"]);
  });

  test("unsent messages take today's words; sent ones keep what went", async () => {
    for (const [kind, status] of [["checkout_today", "pending"], ["checkin_reminder", "sent"]]) {
      await pool.query(
        `INSERT INTO whatsapp_messages (booking_id, kind, status, to_phone, template_name, template_params, preview) VALUES ($1, $2, $3, $4, $5, '["Asha","+91 1"]', 'old words')`,
        [bookingId, kind, status, PHONE, kind === "checkout_today" ? "rk_checkout_today" : "rk_checkin_reminder"],
      );
    }
    const { refreshQueuedPreviews } = await import("./notifications");
    assert.deepEqual(await refreshQueuedPreviews(), { checked: 1, refreshed: 1 });
    const words = async (kind: string) => (await pool.query<{ preview: string }>("SELECT preview FROM whatsapp_messages WHERE booking_id = $1 AND kind = $2", [bookingId, kind])).rows[0]!.preview;
    assert.match(await words("checkout_today"), /check-out is at 11 am today/);
    assert.equal(await words("checkin_reminder"), "old words");
  });

  test("the check-in link adds IDs for its own stay, and a wrong or unknown one opens nothing", async () => {
    const { depositTokenFor } = await import("./deposit-repo");
    const link = (await depositTokenFor(bookingId))!.token;
    assert.equal((await findOnboarding(link))?.booking.id, bookingId);
    assert.equal(await findOnboarding("A".repeat(24)), null);
    await pool.query("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [bookingId]);
    assert.equal(await findOnboarding(link), null);
  });
}
