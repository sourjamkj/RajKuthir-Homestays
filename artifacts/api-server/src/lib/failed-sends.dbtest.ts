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
  const { chatMedia, saveRecentChatMedia } = await import("./wa-media");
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

  test("a guest's photo is saved sealed, and still opens after WhatsApp deletes it", async () => {
    await ensureWaInboundTables();
    const photo = Buffer.from("a photo");
    const id = `m${Date.now()}`;
    let gone = false;
    let lookups = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      if (String(input).includes("lookaside")) return new Response(photo);
      lookups += 1;
      return gone || !String(input).endsWith(id)
        ? Response.json({ error: { message: "does not exist" } }, { status: 400 })
        : Response.json({ url: "https://lookaside.example/x", mime_type: "image/jpeg" });
    }) as typeof fetch;
    const store = (waId: string, mediaId: string) =>
      pool.query("INSERT INTO wa_inbound_messages (wa_id, phone, msg_type, payload, direction, created_at) VALUES ($1, '919999900001', 'image', $2, 'inbound', now())", [waId, JSON.stringify({ image: { id: mediaId } })]);
    await store(`w1${id}`, id);
    await store(`w2${id}`, `${id}-gone`);

    assert.equal(await saveRecentChatMedia(), 1);
    const { rows } = await pool.query<{ file_data: Buffer }>("SELECT file_data FROM wa_media WHERE media_id = $1", [id]);
    assert.ok(!rows[0]!.file_data.includes(photo));

    gone = true;
    lookups = 0;
    const got = await chatMedia(id);
    assert.ok(got.ok && got.bytes.equals(photo) && got.mimeType === "image/jpeg");
    await saveRecentChatMedia();
    assert.equal(lookups, 0, "neither the saved photo nor the deleted one is asked for again");
    const missing = await chatMedia(`${id}-gone`);
    assert.ok(!missing.ok && missing.status === 410);
  });
}
