import { test } from "node:test";
import assert from "node:assert/strict";

import { consentView } from "./marketing-consent.ts";

test("a guest nobody asked has no yes yet", () => {
  const v = consentView({ marketingOptOut: true });
  assert.equal(v.state, "no_answer");
  assert.equal(v.label, "No yes yet");
  assert.equal(v.nextOptOut, false);
});

test("an agreed guest shows when it was marked and can be opted out", () => {
  const v = consentView({ marketingOptOut: false, marketingConsentAt: "2026-12-14T12:00:00Z", marketingConsentSource: "owner" });
  assert.equal(v.state, "agreed");
  assert.equal(v.detail, "You marked it 14 Dec");
  assert.equal(v.nextOptOut, true);
});

test("a STOP on WhatsApp reads as the guest's own opt-out", () => {
  const v = consentView({ marketingOptOut: true, marketingConsentAt: "2026-12-14T20:00:00Z", marketingConsentSource: "whatsapp_stop" });
  assert.equal(v.state, "opted_out");
  assert.equal(v.detail, "Sent STOP on WhatsApp 15 Dec");
});
