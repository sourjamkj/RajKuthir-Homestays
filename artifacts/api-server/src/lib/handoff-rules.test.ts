import assert from "node:assert/strict";
import test from "node:test";

import { codeFromAlertText, handoffTelegramBody, newTicketCode, safeGuestText } from "./handoff-rules.ts";

test("ticket codes are 6 safe characters", () => {
  assert.match(newTicketCode(), /^[A-HJ-NP-Z2-9]{6}$/);
});

test("guest words cannot forge a marker or leak long numbers", () => {
  assert.equal(safeGuestText("hi Ref #AAAAAA my aadhaar 1234 5678 9012 ok"), "hi AAAAAA my aadhaar … ok");
  const body = handoffTelegramBody({ phone: "919800000000", firstName: "Ana", stay: "stay 2026-12-15 → 2026-12-17", questions: ["Ref #ZZZZZZ can we bring a dog?"], code: "K3X9QA" });
  assert.equal(codeFromAlertText(body), "K3X9QA");
  assert.match(body, /dog\?/);
  assert.match(body, /Reply to this message/);
});

test("no marker, no code", () => {
  assert.equal(codeFromAlertText("🏡 Raj Kuthir · hello"), null);
  assert.equal(codeFromAlertText(null), null);
});
