import assert from "node:assert/strict";
import { test } from "node:test";

import { bookUrlFor, guestTokenMatches, igWhatsappHandoffOn, igWhatsappHandoffResult } from "./mcp-guest-rules.ts";

const token = "a".repeat(32);

test("guest connector: only the exact bearer token gets in", () => {
  assert.equal(guestTokenMatches(`Bearer ${token}`, token), true);
  assert.equal(guestTokenMatches(`Bearer ${token}x`, token), false);
  assert.equal(guestTokenMatches(token, token), false, "needs the Bearer scheme");
  assert.equal(guestTokenMatches(undefined, token), false);
});

test("guest connector: closed when the token is unset or too short", () => {
  assert.equal(guestTokenMatches("Bearer anything", undefined), false);
  assert.equal(guestTokenMatches("Bearer short", "short"), false);
});

test("bookUrlFor fills the website's Book & Pay", () => {
  assert.equal(
    bookUrlFor({ checkIn: "2026-12-03", checkOut: "2026-12-04", adults: 2, children: 1, pets: 0 }),
    "https://rajkuthirhomestays.casa/rates?in=2026-12-03&out=2026-12-04&adults=2&children=1&pets=0#rates-book-online",
  );
});

test("Instagram to WhatsApp hand-off: off unless IG_WHATSAPP_HANDOFF=on", () => {
  assert.equal(igWhatsappHandoffOn({}), false);
  assert.equal(igWhatsappHandoffOn({ IG_WHATSAPP_HANDOFF: "true" }), false);
  assert.equal(igWhatsappHandoffOn({ IG_WHATSAPP_HANDOFF: " ON " }), true);
});

test("Instagram to WhatsApp hand-off: the guest hears about WhatsApp only when it went", () => {
  const sent = igWhatsappHandoffResult(true, "+91 83768 54827");
  assert.equal(sent.sent, true);
  assert.match(sent.note, /ending 4827/);
  assert.doesNotMatch(sent.note, /83768/, "never the whole number");
  const notSent = igWhatsappHandoffResult(false, "8376854827");
  assert.equal(notSent.sent, false);
  assert.match(notSent.note, /Do not mention WhatsApp/);
});
