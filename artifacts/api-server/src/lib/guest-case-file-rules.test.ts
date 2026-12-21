import test from "node:test";
import assert from "node:assert/strict";
import { formatCaseFile, sinceAssistant, unansweredGuestCount, type CaseLine } from "./guest-case-file-rules.ts";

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
