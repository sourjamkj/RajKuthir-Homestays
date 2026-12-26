import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { MediaRead } from "./media-read-rules";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL, so `pnpm test` still runs anywhere.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("saved image reads (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  process.env["DATABASE_URL"] = url;
  Object.assign(process.env, { MEDIA_READER: "on", MEDIA_READER_GEMINI_MODEL: "off", ANTHROPIC_API_KEY: "test" });
  const { pool } = await import("@workspace/db");
  const { readImage, savedRead, saveRead } = await import("./media-read");
  const { createHash } = await import("node:crypto");
  after(() => pool.end());

  const answer = (klass: string) => ({ klass, confidence: 0.9, instructionsSeen: false, summary: "A villa garden", amountInr: null, refLast4: null, reference: null, handle: null, followers: null, views30d: null, viewers30d: null, interactions30d: null, nonFollowerPct: null, topCity: null, following: null, niche: null });
  const png = (tail: string) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(tail.padEnd(64, "."))]);
  const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");

  test("an image read before a restart is not sent to a model again", async () => {
    let calls = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(answer("property_photo")) }] }));
    }) as typeof fetch;
    try {
      const before = png(`kept ${Date.now()}`);
      // Read by the process before this one: only the database knows it.
      await saveRead(hash(before), { ...answer("property_photo"), klass: "property_photo", creator: null } as MediaRead);
      assert.equal((await readImage(before, "ig:1"))?.summary, "A villa garden");
      assert.equal(calls, 0);
      const fresh = png(`new ${Date.now()}`);
      assert.equal((await readImage(fresh, "ig:1"))?.klass, "property_photo");
      assert.equal(calls, 1);
      assert.equal((await savedRead(hash(fresh)))?.klass, "property_photo");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a payment screenshot's extract is never kept", async () => {
    await saveRead("pay-test", { ...answer("payment_proof"), klass: "payment_proof", creator: null } as MediaRead);
    assert.equal(await savedRead("pay-test"), null);
  });
}
