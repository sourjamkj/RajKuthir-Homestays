import test from "node:test";
import assert from "node:assert/strict";
import { formatCaseFile, formatChatLines, sinceAssistant, unansweredGuestCount, whoSent, type CaseLine } from "./guest-case-file-rules.ts";
import { HERMES_ERROR_HANDOFF_TEXT } from "./ai-retry-rules.ts";

const chat: CaseLine[] = [
  { who: "guest", text: "Is 20-22 Dec free for 4 adults and a Labrador?" },
  { who: "host", text: "Yes, ₹9,000 for two nights." },
  { who: "guest", text: "Is breakfast included?" },
  { who: "guest", text: "And can we check in early?" },
];

test("the case file counts the guest's open messages and says who replied last, including our host", () => {
  assert.equal(unansweredGuestCount(chat), 2);
  assert.equal(unansweredGuestCount([...chat, { who: "assistant", text: "Breakfast is extra." }]), 0);
  const file = formatCaseFile({ stay: "Enquiry · 2026-12-20 → 2026-12-22 · 4 adults", lines: chat, includeChat: true });
  assert.ok(file.includes("Last reply from us: our host"));
  assert.ok(file.includes("Guest messages still unanswered: 2"));
  assert.ok(file.includes("Our host: Yes, ₹9,000 for two nights."));
  assert.ok(file.startsWith("[Guest case file"));
});

test("Instagram's case file leaves the chat out (the model already has it) and long lines are cut", () => {
  const file = formatCaseFile({ stay: null, lines: [{ who: "guest", text: "x".repeat(400) }], includeChat: false });
  assert.ok(!file.includes("Recent chat"));
  assert.ok(file.includes("no booking or enquiry linked"));
  const full = formatCaseFile({ stay: null, lines: [{ who: "guest", text: "x".repeat(400) }], includeChat: true });
  assert.ok(full.includes("…") && !full.includes("x".repeat(301)));
});

test("only what the assistant hasn't seen is resent: the messages after its own last reply", () => {
  const lines: CaseLine[] = [
    { who: "guest", text: "Hi" },
    { who: "assistant", text: "Hello! Dates?" },
    { who: "guest", text: "20-22 Dec" },
    { who: "host", text: "Sent you the quote" },
  ];
  assert.deepEqual(sinceAssistant(lines).map((l) => l.who), ["guest", "host"]);
  assert.equal(sinceAssistant([...lines, { who: "assistant", text: "ok" }]).length, 0);
  assert.equal(sinceAssistant(chat).length, 4);
});


test("a template we sent stays in what the assistant hasn't seen, so a button tap arrives with the message it answers", () => {
  const lines: CaseLine[] = [
    { who: "assistant", text: "Happy to help." },
    { who: "template", text: "Hello Riya, we still need a photo ID for every guest... Tap *ID HELP* below" },
    { who: "guest", text: "ID HELP" },
  ];
  assert.deepEqual(sinceAssistant(lines).map((l) => l.who), ["template", "guest"]);
  assert.match(formatCaseFile({ stay: null, lines, includeChat: true }), /Our automated message: Hello Riya/);
  assert.match(formatCaseFile({ stay: null, lines, includeChat: false }), /Last reply from us: our automated message/);
});

test("the fixed holding line is not the assistant's reply, so the next model still sees the open question", () => {
  assert.equal(whoSent("outbound", "send_text", HERMES_ERROR_HANDOFF_TEXT), "template");
  assert.equal(whoSent("outbound", "hermes", HERMES_ERROR_HANDOFF_TEXT), "template");
  assert.equal(whoSent("outbound", "hermes", "Two nights are Rs 7,000."), "assistant");
  assert.equal(whoSent("outbound", "owner_inbox", "On my way"), "host");
  assert.equal(whoSent("inbound", null, "How do I pay the deposit?"), "guest");
  const lines: CaseLine[] = [
    { who: "assistant", text: "Welcome!" },
    { who: "guest", text: "How do I pay the deposit?" },
    { who: whoSent("outbound", "send_text", HERMES_ERROR_HANDOFF_TEXT), text: HERMES_ERROR_HANDOFF_TEXT },
  ];
  assert.deepEqual(sinceAssistant(lines).map((l) => l.who), ["guest", "template"]);
});

test("when Hermes takes the chat back, it sees our host's Telegram reply and the guest's words after it", () => {
  const lines: CaseLine[] = [
    { who: "assistant", text: "Welcome!" },
    { who: "guest", text: "Can we check in early?" },
    { who: whoSent("outbound", "owner_inbox", "Yes, from 10 AM for Rs 300."), text: "Yes, from 10 AM for Rs 300." },
    { who: "guest", text: "Great, how do I pay that?" },
  ];
  const gap = formatChatLines(sinceAssistant(lines), "Since your last reply:");
  assert.match(gap, /Guest: Can we check in early\?\nOur host: Yes, from 10 AM for Rs 300\.\nGuest: Great, how do I pay that\?/);
});
