import { test } from "node:test";
import assert from "node:assert/strict";

import { draftButtons, draftCard, normaliseHandle, windowClosedLine, windowClosesAt } from "./guest-drafts-rules.ts";

test("a handle is found however the owner writes it", () => {
  assert.equal(normaliseHandle("@MechFoodie"), "mechfoodie");
  assert.equal(normaliseHandle("https://www.instagram.com/mechfoodie/?hl=en"), "mechfoodie");
  assert.equal(normaliseHandle("not a handle!"), null);
  assert.equal(normaliseHandle(42), null);
});

test("the window closes 24 hours after the guest's last message", () => {
  const last = new Date("2026-12-24T05:34:56Z");
  assert.equal(windowClosesAt(last)?.toISOString(), "2026-12-25T05:34:56.000Z");
  assert.equal(windowClosesAt(null), null);
  assert.match(windowClosedLine("@mechfoodie", "Instagram", last), /last wrote on 24 Dec.*11:04 am.*closed at 25 Dec.*11:04 am/i);
  assert.match(windowClosedLine("@x", "Instagram", null), /never written/);
});

test("the card shows the exact text, its code and buttons within Telegram's 64-byte limit", () => {
  const card = draftCard({ code: "K7M2QX", who: "@mechfoodie", channelName: "Instagram", text: "Hi Ani,\n• 17–19 Jan", closesAt: new Date("2026-12-25T05:34:56Z") });
  assert.ok(card.body.startsWith("Hi Ani,\n• 17–19 Jan\n"));
  assert.match(card.body, /Draft #K7M2QX · Instagram · nothing sent yet/);
  assert.deepEqual(card.buttons, draftButtons("K7M2QX"));
  for (const [, data] of card.buttons.flat()) assert.ok(Buffer.byteLength(data) <= 64 && /^gd:[shc]:K7M2QX$/.test(data));
});
