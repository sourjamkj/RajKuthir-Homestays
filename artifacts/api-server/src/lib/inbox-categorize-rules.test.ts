import test from "node:test";
import assert from "node:assert/strict";
import { categorizeConversation, collabFirstReply } from "./inbox-categorize-rules.ts";

test("collab outreach is categorized collab (creator terms)", () => {
  assert.equal(categorizeConversation(["Hi, I'm a content creator, interested in a collab"]), "collab");
  assert.equal(categorizeConversation(["Can we do a barter for my reels?"]), "collab");
  assert.equal(categorizeConversation(["Send me your media kit, we have 50k followers"]), "collab");
  assert.equal(categorizeConversation(["Share your Instagram Insights screenshot"]), "collab");
});

test("collab handle or instagram link is categorized collab", () => {
  assert.equal(categorizeConversation(["Hi @creator_handle, love your villa"]), "collab");
  assert.equal(categorizeConversation(["See instagram.com/xyz for my work"]), "collab");
});

test("genuine booking enquiry is categorized lead, not collab", () => {
  assert.equal(categorizeConversation(["Price for 2 adults, 13–15 Dec?"]), "lead");
  assert.equal(categorizeConversation(["Are you available for a wedding, one night?"]), "lead");
  assert.equal(categorizeConversation(["Can I book 3 nights for 4 guests?"]), "lead");
  assert.equal(categorizeConversation(["What's the check-in time and rates?"]), "lead");
});

test("other messages are neither collab nor lead", () => {
  assert.equal(categorizeConversation(["Hello"]), "other");
  assert.equal(categorizeConversation(["Thanks"]), "other");
  assert.equal(categorizeConversation(["Where is Santiniketan?"]), "other");
});

test("collab first reply asks for handle and Insights and never names terms", () => {
  for (const channel of ["whatsapp", "instagram"] as const) {
    const r = collabFirstReply(channel);
    assert.ok(/thank/i.test(r));
    assert.ok(/handle/i.test(r));
    assert.ok(/insight/i.test(r));
    assert.ok(!/\b(discount|cash|price|rate|deliverable|who decides)\b/i.test(r));
  }
});
