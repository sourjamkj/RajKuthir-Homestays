import { createHash } from "node:crypto";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import net, { type AddressInfo } from "node:net";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL. Meta is faked: nothing leaves.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("failed sends and saved chat files (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  Object.assign(process.env, { DATABASE_URL: url, WHATSAPP_ENABLED: "true", WHATSAPP_PHONE_NUMBER_ID: "1", WHATSAPP_ACCESS_TOKEN: "t", MAIL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") });
  const { pool } = await import("@workspace/db");
  const { sendTemplate } = await import("./whatsapp-client");
  const { classifyFailure } = await import("./outbox-rules");
  const { chatMedia, dropOldChatMedia } = await import("./wa-media");
  const { saveRead, saveRecentChatMedia } = await import("./media-read");
  const { ensureWaInboundTables } = await import("./wa-webhook");
  const realFetch = globalThis.fetch;
  after(async () => {
    globalThis.fetch = realFetch;
    await pool.end();
  });

  /** Sends one template with Meta replaced by `target`. */
  const sendTo = async (target: string) => {
    globalThis.fetch = ((_: unknown, init?: RequestInit) => realFetch(target, init)) as typeof fetch;
    const out = await sendTemplate({ to: "919999900001", templateName: "t", params: [] });
    assert.equal(out.ok, false);
    return classifyFailure(out as Extract<typeof out, { ok: false }>, 0).kind;
  };

  test("a send that never connected is retried; one that may have reached Meta is not", async () => {
    // Dropped during the TLS handshake.
    const tls = net.createServer((c) => c.once("data", () => c.destroy())).listen(0);
    // Takes the whole request, then hangs up without an answer.
    const http = net.createServer((c) => c.once("data", () => setTimeout(() => c.destroy(), 50))).listen(0);
    try {
      assert.equal(await sendTo(`https://127.0.0.1:${(tls.address() as AddressInfo).port}/`), "retry");
      assert.equal(await sendTo(`http://127.0.0.1:${(http.address() as AddressInfo).port}/`), "unknown");
    } finally {
      tls.close();
      http.close();
    }
  });

  test("a guest's photo is saved sealed and opens after WhatsApp deletes it; an ID or unread file is never copied", async () => {
    await ensureWaInboundTables();
    const id = `m${Date.now()}`;
    // Each file's bytes are its name, so every one has its own hash.
    const files = ["photo", "id", "unread", "doc", "voice"].map((name) => `${id}-${name}`);
    let gone = false;
    let lookups = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("lookaside")) return new Response(url.split("/").pop());
      lookups += 1;
      const name = files.find((f) => url.endsWith(f));
      return gone || !name
        ? Response.json({ error: { message: "does not exist" } }, { status: 400 })
        : Response.json({ url: `https://lookaside.example/${name}`, mime_type: "image/jpeg" });
    }) as typeof fetch;
    const store = (type: string, mediaId: string) =>
      pool.query("INSERT INTO wa_inbound_messages (wa_id, phone, msg_type, payload, direction, created_at) VALUES ($1, '919999900001', $2, $3, 'inbound', now())", [`w-${mediaId}`, type, JSON.stringify({ [type]: { id: mediaId } })]);
    for (const f of files) await store(f.endsWith("doc") ? "document" : f.endsWith("voice") ? "audio" : "image", f);
    await store("image", `${id}-gone`);
    const read = (klass: string) => ({ klass, confidence: 0.4 }) as Parameters<typeof saveRead>[1];
    await saveRead(createHash("sha256").update(`${id}-photo`).digest("hex"), read("property_photo"));
    await saveRead(createHash("sha256").update(`${id}-id`).digest("hex"), read("id_document"));
    await dropOldChatMedia(); // creates the table
    await pool.query("INSERT INTO wa_media (media_id, file_data, created_at) VALUES ($1, 'x', now() - interval '91 days'), ($2, 'x', now() - interval '89 days')", [`${id}-old`, `${id}-newer`]);

    assert.equal(await saveRecentChatMedia(), 2, "the read photo and the voice note");
    const { rows } = await pool.query<{ media_id: string; file_data: Buffer }>("SELECT media_id, file_data FROM wa_media WHERE media_id LIKE $1 AND file_data IS NOT NULL ORDER BY media_id", [`${id}%`]);
    assert.deepEqual(rows.map((r) => r.media_id), [`${id}-newer`, `${id}-photo`, `${id}-voice`], "no ID, unread photo, document or copy older than 90 days");
    assert.ok(!rows[1]!.file_data.includes(`${id}-photo`));

    gone = true;
    lookups = 0;
    const got = await chatMedia(`${id}-photo`);
    assert.ok(got.ok && got.bytes.toString() === `${id}-photo` && got.mimeType === "image/jpeg");
    await saveRecentChatMedia();
    assert.equal(lookups, 0, "nothing already settled is asked for again");
    const missing = await chatMedia(`${id}-id`);
    assert.ok(!missing.ok && missing.status === 410);
  });
}
