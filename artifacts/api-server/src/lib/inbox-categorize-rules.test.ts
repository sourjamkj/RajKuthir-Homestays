import test from "node:test";
import assert from "node:assert/strict";
import {
  categorizeConversation,
  collabFirstReply,
  hasCollabSubmission,
  lastMessageIsUnansweredInbound,
  leadFollowUpReply,
} from "./inbox-categorize-rules.ts";

test("converted booking wins over lead or collab keywords", () => {
  assert.equal(
    categorizeConversation({
      texts: ["Can I get rates for 2 nights?"],
      hasBooking: true,
      bookingStatus: "confirmed",
    }),
    "converted",
  );
  // Cancelled booking returns to active lead/collab triage.
  assert.equal(
    categorizeConversation({
      texts: ["Can I book next weekend for 2 guests?"],
      hasBooking: true,
      bookingStatus: "cancelled",
    }),
    "lead",
  );
});

test("collab outreach is categorized collab", () => {
  assert.equal(categorizeConversation(["Hi, I'm a content creator, interested in a collab"]), "collab");
  assert.equal(categorizeConversation(["Can we do a barter for my reels?"]), "collab");
  assert.equal(categorizeConversation(["Hi @creator_handle, love your villa"]), "collab");
  assert.equal(categorizeConversation(["See instagram.com/xyz for my work"]), "collab");
});

test("genuine booking enquiry is categorized lead, not collab", () => {
  assert.equal(categorizeConversation(["Price for 2 adults, 13–15 Dec?"]), "lead");
  assert.equal(categorizeConversation(["Are you available for a wedding, one night?"]), "lead");
  assert.equal(categorizeConversation(["Can I book 3 nights for 4 guests?"]), "lead");
});

test("other messages fall cleanly into other", () => {
  assert.equal(categorizeConversation(["Hello"]), "other");
  assert.equal(categorizeConversation([]), "other");
});

test("collabFirstReply clarifies café pitch and never reveals private terms", () => {
  const reply = collabFirstReply("instagram", ["Love your cafe, collab?"]);
  assert.match(reply, /private 2-bedroom villa homestay/i);
  assert.match(reply, /Instagram handle/i);
  assert.match(reply, /Insights for the last 30 days/i);
  assert.doesNotMatch(reply, /\b(discount|cash|free|barter|ceiling|off-peak|deliverable|who decides|%\s*off)\b/i);
});

test("leadFollowUpReply enforces WhatsApp no-links rule and IG/draft direct info + ₹2,500 deposit", () => {
  const wa = leadFollowUpReply("whatsapp", ["Rates?"]);
  assert.doesNotMatch(wa, /https?:\/\/|rajkuthirhomestays\.casa/i);
  assert.match(wa, /2,500/);

  const ig = leadFollowUpReply("instagram", ["Rates?"]);
  assert.match(ig, /rajkuthirhomestays\.casa/);
  assert.match(ig, /\+91 84201 13934/);
  assert.match(ig, /2,500/);
});

test("hasCollabSubmission and lastMessageIsUnansweredInbound guard repeat sends", () => {
  assert.equal(hasCollabSubmission(["@travel_diaries"], 0), false);
  assert.equal(hasCollabSubmission(["@travel_diaries, 25k followers and 40k reach in Insights"], 0), true);
  assert.equal(hasCollabSubmission(["@travel_diaries"], 2), true);

  assert.equal(lastMessageIsUnansweredInbound([{ direction: "inbound" }]), true);
  assert.equal(lastMessageIsUnansweredInbound([{ direction: "in" }]), true);
  assert.equal(lastMessageIsUnansweredInbound([{ direction: "inbound" }, { direction: "outbound" }]), false);
  assert.equal(lastMessageIsUnansweredInbound([{ direction: "in" }, { direction: "echo" }]), false);
  assert.equal(lastMessageIsUnansweredInbound([]), false);
});

test("collabFirstReply: on Instagram with the account known, only Insights are asked for", () => {
  assert.doesNotMatch(collabFirstReply("instagram", [], "potherpanchali_"), /Instagram handle/);
  assert.match(collabFirstReply("instagram", []), /Instagram handle/);
  assert.match(collabFirstReply("whatsapp", [], "x"), /Instagram handle/);
});
