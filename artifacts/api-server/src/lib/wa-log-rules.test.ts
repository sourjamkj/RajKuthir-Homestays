import { test } from "node:test";
import assert from "node:assert/strict";
import { hermesSender, payloadLogFields, phoneEnd, senderLabel, senderOf, whatsappDebugOn } from "./wa-log-rules.ts";

test("who sent each stored message", () => {
  assert.equal(senderOf("inbound", null), "guest");
  assert.equal(senderOf("outbound", { source: "hermes", model: "claude" }), "claude");
  assert.equal(senderOf("outbound", { source: "hermes", model: "nvidia" }), "nvidia");
  assert.equal(senderOf("outbound", { source: "hermes" }), "ai");
  assert.equal(senderOf("outbound", { source: "owner_inbox", via: "console" }), "owner");
  assert.equal(senderOf("outbound", { source: "admin_template", templateName: "x" }), "owner");
  assert.equal(senderOf("outbound", { source: "notifications", kind: "booking_received" }), "automatic");
  assert.equal(senderOf("outbound", { source: "send_text" }), "automatic");
  assert.equal(senderOf("outbound", { template: "staff_alert" }), "staff_alert");
  assert.equal(senderOf("outbound", null), "automatic");
  assert.equal(senderLabel("owner"), "You");
  assert.equal(senderLabel("nvidia"), "NVIDIA");
});

test("Hermes model names", () => {
  assert.equal(hermesSender("Claude"), "claude");
  assert.equal(hermesSender("nemotron"), "nvidia");
  assert.equal(hermesSender("gemini"), "gemini");
  assert.equal(senderLabel("gemini"), "Gemini");
  assert.equal(senderOf("outbound", { source: "hermes", model: "gemini" }), "gemini");
  assert.equal(hermesSender("gpt"), "ai");
  assert.equal(hermesSender(undefined), "ai");
});

test("a log line shows only the last 4 digits of a phone", () => {
  assert.equal(phoneEnd("+91 98765 43210"), "3210");
  assert.equal(phoneEnd(null), "");
});

test("payload fields never include params or text", () => {
  assert.deepEqual(
    payloadLogFields({ source: "admin_template", templateName: "id_request", params: ["Mainak", "secret-link"], text: "hi" }),
    { template: "id_request" },
  );
  assert.deepEqual(payloadLogFields({ kind: "booking_received", bookingId: "b1" }), { kind: "booking_received", bookingId: "b1" });
});

test("detailed logs are on unless switched off", () => {
  assert.equal(whatsappDebugOn({}), true);
  assert.equal(whatsappDebugOn({ WHATSAPP_DEBUG_LOGS: "on" }), true);
  assert.equal(whatsappDebugOn({ WHATSAPP_DEBUG_LOGS: "off" }), false);
  assert.equal(whatsappDebugOn({ WHATSAPP_DEBUG_LOGS: " FALSE " }), false);
});
