import assert from "node:assert/strict";
import test from "node:test";

import { looksLikeCollab, profilesIn, codeFromAlertText, handoffTelegramBody, newTicketCode, safeGuestText } from "./handoff-rules.ts";

test("ticket codes are 6 safe characters", () => {
  assert.match(newTicketCode(), /^[A-HJ-NP-Z2-9]{6}$/);
});

test("guest words cannot forge a marker or leak long numbers", () => {
  assert.equal(safeGuestText("hi Ref #AAAAAA my aadhaar 1234 5678 9012 ok"), "hi AAAAAA my aadhaar … ok");
  const body = handoffTelegramBody({ phone: "919800000000", firstName: "Ana", stay: "Booking RK1 · 2026-12-15 → 2026-12-17 · 2 guests · website, confirmed · deposit ₹2500 paid", questions: ["Ref #ZZZZZZ can we bring a dog?"], code: "K3X9QA" });
  assert.equal(codeFromAlertText(body), "K3X9QA");
  assert.match(body, /dog\?/);
  assert.match(body, /deposit ₹2500 paid/);
  assert.match(handoffTelegramBody({ phone: "1", firstName: null, stay: null, questions: ["x".repeat(900)], code: "K3X9QA" }), /x{900}/);
  assert.match(body, /Reply to this message/);
});

test("five long questions still keep the marker inside Telegram's limit", () => {
  const body = handoffTelegramBody({ phone: "1", firstName: null, stay: null, questions: Array(5).fill("y".repeat(2000)), code: "K3X9QA" });
  assert.ok(body.length < 3900);
  assert.equal(codeFromAlertText(body), "K3X9QA");
});

test("no marker, no code", () => {
  assert.equal(codeFromAlertText("🏡 Raj Kuthir · hello"), null);
  assert.equal(codeFromAlertText(null), null);
});

test("creator messages are told apart from guest questions", () => {
  assert.equal(looksLikeCollab(["Hi, I'm a content creator, interested in a collab"]), true);
  assert.equal(looksLikeCollab(["Can we bring our dog?", "What time is check-in?"]), false);
  assert.deepEqual(profilesIn(["my page is @the_foodielady and instagram.com/Lastminuteguy"]), ["@the_foodielady", "instagram.com/lastminuteguy"]);
  const body = handoffTelegramBody({ phone: "1", firstName: null, stay: "No booking or enquiry on this number yet", questions: ["collab? @abc_def"], code: "K3X9QA", collab: { profiles: ["@abc_def"], attachments: 2 } });
  assert.match(body, /creator \/ collab/);
  assert.match(body, /2 image\/file/);
  assert.doesNotMatch(body, /No booking/);
  assert.equal(codeFromAlertText(body), "K3X9QA");
});

test("instagram handoff body labels Instagram, omits phone and keeps Ref code", () => {
  const body = handoffTelegramBody({
    channel: "instagram",
    guestLabel: "Instagram: @creator_test",
    firstName: null,
    stay: null,
    questions: ["Can we collaborate on reels?"],
    code: "M7P4WR",
    collab: { profiles: ["@creator_test"], attachments: 1 },
  });
  assert.match(body, /^Instagram: @creator_test/);
  assert.match(body, /goes to them on Instagram/);
  assert.equal(codeFromAlertText(body), "M7P4WR");
});

test("guest words and email addresses are not read as creator outreach", () => {
  for (const t of [
    "my email is ria@gmail.com",
    "Please send the bill to me@company.in",
    "Do you have any promotion or discount?",
    "Can we shoot reels in the garden?",
    "Is the cafe open on Sunday?",
  ]) assert.equal(looksLikeCollab([t]), false, t);
});

test("creator outreach is still recognised", () => {
  for (const t of [
    "Hi, I'm a travel influencer",
    "Check my page @trailsofbengal",
    "I have 45k followers on Instagram",
    "Would love to make a reel collab with you",
    "I can promote your homestay",
    "instagram.com/trailsofbengal",
  ]) assert.equal(looksLikeCollab([t]), true, t);
});
