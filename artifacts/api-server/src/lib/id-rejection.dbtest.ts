import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL, so `pnpm test` still runs anywhere.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("ID rejection messages (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  // Its own database: the other database tests keep bare versions of the same tables.
  const own = new URL(url);
  own.pathname = "/id_rejection_test";
  process.env["DATABASE_URL"] = own.toString();
  Object.assign(process.env, {
    WHATSAPP_ENABLED: "true", WHATSAPP_PHONE_NUMBER_ID: "1", WHATSAPP_ACCESS_TOKEN: "test", ANTHROPIC_API_KEY: "test",
    MAIL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  });
  delete process.env["WHATSAPP_ID_REJECTED_TEMPLATE"];
  delete process.env["GEMINI_API_KEY"];

  const { drizzle } = await import("drizzle-orm/node-postgres");
  const admin = drizzle(url);
  await admin.execute("DROP DATABASE IF EXISTS id_rejection_test");
  await admin.execute("CREATE DATABASE id_rejection_test");
  await admin.$client.end();

  const dbModule = await import("@workspace/db");
  const { pool } = dbModule;
  const { getTableConfig, PgDialect, PgTable } = await import("drizzle-orm/pg-core");
  const { is, SQL } = await import("drizzle-orm");
  // The tables as the app's own schema declares them, without foreign keys.
  for (const table of Object.values(dbModule).filter((t) => is(t, PgTable))) {
    const { name, columns, indexes } = getTableConfig(table as InstanceType<typeof PgTable>);
    const defs: string[] = [];
    for (const c of columns) {
      const type = c.getSQLType();
      if (c.enumValues?.length && !/^(text|varchar)/.test(type)) {
        await pool.query(`DO $$ BEGIN CREATE TYPE ${type} AS ENUM (${c.enumValues.map((v) => `'${v}'`).join(",")}); EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
      }
      const d = c.default;
      const value = d === undefined ? null : is(d, SQL) ? new PgDialect().sqlToQuery(d).sql : `'${typeof d === "object" ? JSON.stringify(d) : String(d)}'`;
      defs.push(`"${c.name}" ${type}${value ? ` DEFAULT ${value}` : ""}${c.primary ? " PRIMARY KEY" : ""}`);
    }
    await pool.query(`CREATE TABLE IF NOT EXISTS "${name}" (${defs.join(", ")})`);
    for (const { config } of indexes.filter((i) => i.config.unique && !i.config.where)) {
      await pool.query(`CREATE UNIQUE INDEX ON "${name}" (${config.columns.map((c) => `"${(c as { name: string }).name}"`).join(",")})`);
    }
  }

  const { checkUploadedIds } = await import("./id-check");
  const { createOrRefreshOnboarding, findOnboarding } = await import("./guest-onboarding-repo");
  const { ensureGuestDocumentSlots } = await import("./guest-id-slots");
  const { ensureWaInboundTables } = await import("./wa-webhook");
  const { runNotifications } = await import("./notifications");
  const { setOwnerSettingsState } = await import("./owner-settings-state");
  setOwnerSettingsState({ whatsappMode: "api", whatsappAutoSend: ["verification_reminder"] } as never);
  await ensureGuestDocumentSlots();
  await ensureWaInboundTables();

  /** What Claude says of the next upload, and what Meta was asked to send. */
  let readable = false;
  let metaRefuses = false;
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

  const upload = async (slot: number, via: "page" | "chat" = "page") => {
    await pool.query("UPDATE guest_documents SET deleted_at = now() WHERE booking_id = $1 AND status = 'rejected'", [bookingId]);
    const id = (await pool.query(
      `INSERT INTO guest_documents (booking_id, document_type, source, original_filename, mime_type, file_data, status) VALUES ($1, 'Aadhaar', 'upload', 'id.jpg', 'image/jpeg', $2, 'submitted') RETURNING id`,
      [bookingId, Buffer.from("photo")],
    )).rows[0].id;
    await pool.query("INSERT INTO guest_document_slots VALUES ($1, $2, $3, $4, 'adult', 'aadhaar', 'Back')", [id, bookingId, slot, `Guest ${slot} Name`]);
    await pool.query("UPDATE guest_onboarding SET status = 'submitted' WHERE booking_id = $1", [bookingId]);
    const before = (await alerts()).length;
    await checkUploadedIds(bookingId, [slot], via);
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
}
