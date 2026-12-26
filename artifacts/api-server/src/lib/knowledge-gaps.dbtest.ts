import { test, after } from "node:test";
import assert from "node:assert/strict";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL, so `pnpm test` still runs anywhere.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("questions Hermes missed (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  process.env["DATABASE_URL"] = url;
  process.env["ANTHROPIC_API_KEY"] = "test";
  const { pool } = await import("@workspace/db");
  const { ensureWaInboundTables } = await import("./wa-webhook");
  const { findKnowledgeGaps } = await import("./wa-knowledge-gaps");
  const { approvedKnowledgeText, listBusinessKnowledge, reviewKnowledgeCandidate } = await import("./whatsapp-knowledge");
  await pool.query("CREATE TABLE IF NOT EXISTS app_settings (key text PRIMARY KEY, value text, updated_at timestamptz NOT NULL DEFAULT now())");
  await ensureWaInboundTables();
  after(async () => {
    // Other database tests make their own bare copies of these tables.
    await pool.query("DROP TABLE IF EXISTS wa_inbound_messages, wa_conversations CASCADE");
    await pool.end();
  });

  test("a missed question is listed once, and becomes a fact only when the owner approves or answers it", async () => {
    await pool.query("DELETE FROM app_settings WHERE key IN ('whatsapp_business_knowledge_v1', 'hermes_gap_check_at')");
    const add = (id: string, direction: string, text: string, minutesAgo: number) =>
      pool.query(
        `INSERT INTO wa_inbound_messages (wa_id, phone, direction, msg_type, body_text, payload, created_at)
         VALUES ($1, '919999900077', $2, 'text', $3, $4, now() - make_interval(mins => $5)) ON CONFLICT DO NOTHING`,
        [id, direction, text, direction === "inbound" ? "{}" : '{"source":"hermes"}', minutesAgo],
      );
    await add("gap1", "inbound", "What is the bungalow number?", 40);
    await add("gap2", "outbound", "Here is our map link.", 39);
    await add("gap3", "inbound", "Is there a washing machine?", 30);
    await add("gap4", "outbound", "I'll pass this to our host.", 29);
    let calls = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({
        stop_reason: "end_turn",
        content: [{ type: "text", text: JSON.stringify({ gaps: [
          { n: 1, answer: "It's Dopati 148, Bandh Nabagram, Bolpur.", source: 1, quote: "Dopati 148, Potro Bunglow" },
          { n: 2, answer: "Yes, there is one.", source: 2, quote: "washing machine" }, // not in any source
        ] }) }],
      }));
    }) as typeof fetch;
    try {
      assert.deepEqual(await findKnowledgeGaps(), { checked: 2, added: 2 });
      assert.deepEqual(await findKnowledgeGaps(), { checked: 0, added: 0 });
      assert.equal(calls, 1);
    } finally {
      globalThis.fetch = realFetch;
    }
    const find = async (t: string) => (await listBusinessKnowledge()).find((e) => e.topic === t)!;
    const number = await find("What is the bungalow number?");
    const washer = await find("Is there a washing machine?");
    assert.deepEqual([number.status, number.answerFrom, washer.status, washer.fact], ["pending", "your website's facts", "pending", ""]);
    assert.equal(await approvedKnowledgeText(), "");
    assert.equal((await reviewKnowledgeCandidate(washer.id, "approve", "owner"))!.status, "pending"); // nothing to approve yet
    await reviewKnowledgeCandidate(number.id, "approve", "owner");
    await reviewKnowledgeCandidate(washer.id, "approve", "owner", "No, but the caretaker can arrange laundry.");
    assert.equal(await approvedKnowledgeText(), "[Is there a washing machine?] No, but the caretaker can arrange laundry.\n[What is the bungalow number?] It's Dopati 148, Bandh Nabagram, Bolpur.");
  });
}
