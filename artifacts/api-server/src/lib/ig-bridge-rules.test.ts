import test from "node:test";
import assert from "node:assert/strict";
import { buildChat, composeReply, igNeedsOwnerHandoff, igSystemPromptWithFacts, needsIntro, sanitizeIgModelReply, selectIgModelOrder, INTRO } from "./ig-bridge-rules.ts";

const now = new Date("2026-12-09T10:00:00Z");
const h = (n: number) => new Date(now.getTime() - n * 3_600_000);

test("intro goes out once per conversation, again only after 24h of silence", () => {
  assert.equal(needsIntro(null, null, now), true);
  assert.equal(needsIntro(h(2), h(1), now), false);
  assert.equal(needsIntro(h(60), h(25), now), true);
  assert.equal(needsIntro(h(60), h(23), now), false);
});

test("reply text never carries a link; the site name only comes from the intro", () => {
  const out = composeReply("Sure! See https://evil.example/x or rajkuthirhomestays.casa/rates **now**", false).join(" ");
  assert.ok(!/https?:|casa|evil/.test(out));
  assert.ok(!out.includes("*"));
  const first = composeReply("Happy to help.", true);
  assert.ok(first[0].startsWith(INTRO) && first[0].includes("rajkuthirhomestays.casa"));
  assert.deepEqual(composeReply("https://only.link", false), []);
});

test("model-name leaks and provider errors are blocked before sending to a guest", () => {
  assert.equal(sanitizeIgModelReply("ESCALATE").ok, false);
  assert.equal(sanitizeIgModelReply("⚠️ Provider error 500").ok, false);
  assert.deepEqual(composeReply("⚠️ check gateway logs", false), []);
  const redacted = composeReply("I run on NVIDIA Nemotron!", false).join(" ");
  assert.ok(!/nemotron|nvidia|claude/i.test(redacted));
  assert.ok(redacted.includes("AI assistant"));
});

test("Instagram defaults to Nemotron-only and enables Claude only when failover toggle is on", () => {
  assert.deepEqual(selectIgModelOrder(false), ["ig-nemotron"]);
  assert.deepEqual(selectIgModelOrder(true), ["ig-nemotron", "hermes-agent"]);
  assert.ok(igSystemPromptWithFacts("[pets] Small dogs allowed").includes("Small dogs allowed"));
});

test("every piece fits Instagram's byte limit", () => {
  for (const p of composeReply("नमस्ते ".repeat(300), true)) assert.ok(Buffer.byteLength(p) <= 1000);
});

test("chat is built for guest text, story replies, and attachments; skipped when answered or unsupported", () => {
  const rows = [
    { direction: "echo", msgType: "text", bodyText: "old reply" },
    { direction: "in", msgType: "text", bodyText: "hi" },
    { direction: "in", msgType: "text", bodyText: "dates?" },
  ];
  assert.deepEqual(buildChat(rows), [{ role: "user", content: "hi\ndates?" }]);
  assert.equal(buildChat([...rows, { direction: "echo", msgType: "text", bodyText: "answer" }]), null);
  assert.equal(buildChat([...rows, { direction: "in", msgType: "unsupported", bodyText: null }]), null);
  assert.equal(buildChat([]), null);

  const reelChat = buildChat([{ direction: "in", msgType: "attachment", bodyText: "ig_reel" }]);
  assert.equal(reelChat?.length, 1);
  assert.match(reelChat![0]!.content, /Instagram Reel/);

  const imgChat = buildChat([{ direction: "in", msgType: "attachment", bodyText: "image" }]);
  assert.match(imgChat![0]!.content, /image attachment/);

  const storyChat = buildChat([{ direction: "in", msgType: "story_reply", bodyText: "Love this view!" }]);
  assert.match(storyChat![0]!.content, /\[Story reply\] Love this view!/);
});

test("flags Instagram handoff for collabs, bookings, host requests or missing bot reply", () => {
  assert.equal(igNeedsOwnerHandoff(["hello"], "Welcome!"), false);
  assert.equal(igNeedsOwnerHandoff(["hello"], null), true);
  assert.equal(igNeedsOwnerHandoff(["Can I book Dec 15-17?"], "Happy to check!"), true);
  assert.equal(igNeedsOwnerHandoff(["Interested in a reel collab"], "Thanks!"), true);
  assert.equal(igNeedsOwnerHandoff(["hello"], "Our host Sourja will help shortly."), true);
});
