import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Source check: this module has extensionless imports, so node:test can't load it.
// A guest-facing session must never get a tool that reads stored WhatsApp conversations.
test("guest MCP registers only the approved guest-safe tools and never reads wa_inbound_messages directly by search", () => {
  const src = readFileSync(new URL("./mcp-guest.ts", import.meta.url), "utf8");
  const tools = [...src.matchAll(/registerTool\(\s*"([a-z_]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(tools, ["create_guest_enquiry", "get_balance_payment", "get_business_knowledge", "get_my_dues", "quote_stay", "request_stay_change", "send_stay_page", "start_ig_stay_booking", "start_stay_booking", "track_guest_request"]);
  assert.ok(!src.includes("search_guest_conversations"));
  assert.ok(!/ILIKE/i.test(src), "no free-text search over stored messages");
});
