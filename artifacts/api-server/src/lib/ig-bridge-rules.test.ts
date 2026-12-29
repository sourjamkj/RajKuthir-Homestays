import { readFileSync } from "node:fs";
import test from "node:test";
import { collabAskHandle } from "./collab-negotiation-rules.ts";
import assert from "node:assert/strict";
import { buildChat, composeReply, igCollabEngineRuns, igCollabRouteNote, extractIgActionLink, igNeedsOwnerHandoff, igSharedPrompt, igSystemPromptWithFacts, needsIntro, ownerReelInsight, sanitizeIgModelReply, selectIgModelOrder, settleWaitMs, INTRO, COLLAB_INTRO } from "./ig-bridge-rules.ts";

const now = new Date("2026-12-09T10:00:00Z");
const h = (n: number) => new Date(now.getTime() - n * 3_600_000);

test("intro goes out once per conversation, again only after 24h of silence", () => {
  assert.equal(needsIntro(null, null, now), true);
  assert.equal(needsIntro(h(2), h(1), now), false);
  assert.equal(needsIntro(h(60), h(25), now), true);
  assert.equal(needsIntro(h(60), h(23), now), false);
});

test("reply preserves verified booking/payment links and extracts CTA action links while stripping others", () => {
  const out = composeReply("Sure! See https://evil.example/x or rajkuthirhomestays.casa/rates **now**", false).join(" ");
  assert.ok(!/https?:|casa|evil/.test(out));
  assert.ok(!out.includes("*"));
  const first = composeReply("Happy to help.", true);
  assert.ok(first[0].startsWith(INTRO) && first[0].includes("rajkuthirhomestays.casa"));
  assert.deepEqual(composeReply("https://only.link", false), []);

  const bookReply = "Your dates are open! Book at https://rajkuthirhomestays.casa/rates?in=2026-12-20&out=2026-12-22&adults=2&children=0&pets=0#rates-book-online";
  const bookPieces = composeReply(bookReply, false);
  assert.ok(bookPieces[0].includes("rajkuthirhomestays.casa/rates?in=2026-12-20"));
  assert.equal(extractIgActionLink(bookPieces[0])?.kind, "book");

  const payReply = "Hold created! Pay advance at https://rajkuthirhomestays.casa/pay#tok_abc123 and also ignore https://phish.test";
  const payPieces = composeReply(payReply, false);
  assert.ok(payPieces[0].includes("https://rajkuthirhomestays.casa/pay#tok_abc123"));
  assert.ok(!payPieces[0].includes("phish.test"));
  assert.equal(extractIgActionLink(payPieces[0])?.kind, "pay");
});

test("links Hermes's rules tell it to send reach Instagram guests, without a booking button", () => {
  const soul = readFileSync(new URL("../../../../services/hermes/SOUL.md", import.meta.url), "utf8");
  for (const url of [
    "https://rajkuthirhomestays.casa/house-rules",
    "https://rajkuthirhomestays.casa/cafe-soi-shantiniketan",
    "https://rajkuthirhomestays.casa/gallery",
    "https://maps.app.goo.gl/aEdaJaaeEy1DZ8Ps8",
  ]) {
    assert.ok(soul.includes(url), url);
    const [piece] = composeReply(`More here: ${url}.`, false);
    assert.equal(piece, `More here: ${url}.`);
    assert.equal(extractIgActionLink(piece!), null);
  }
  assert.ok(!composeReply("See https://rajkuthirhomestays.casa/house-rules/../admin and https://maps.app.goo.gl/other ok", false).join().includes("http"));
});

test("model-name leaks and provider errors are blocked before sending to a guest", () => {
  assert.equal(sanitizeIgModelReply("ESCALATE").ok, false);
  assert.equal(sanitizeIgModelReply("⚠️ Provider error 500").ok, false);
  assert.deepEqual(composeReply("⚠️ check gateway logs", false), []);
  const redacted = composeReply("I run on NVIDIA Nemotron!", false).join(" ");
  assert.ok(!/nemotron|nvidia|claude/i.test(redacted));
  assert.ok(redacted.includes("Marketing Team"));
});

test("Instagram defaults to Nemotron-only and enables Claude only when failover toggle is on", () => {
  assert.deepEqual(selectIgModelOrder(false), ["ig-nemotron"]);
  assert.deepEqual(selectIgModelOrder(true), ["ig-nemotron", "hermes-agent"]);
  const p = igSystemPromptWithFacts("[pets] Small dogs allowed", { igsid: "19001", canHold: true, canOffer: true });
  assert.ok(p.includes("Small dogs allowed"));
  assert.ok(p.includes("[Instagram guest id: 19001]"));
  assert.ok(p.includes("bookingHold=on"));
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

test("flags Instagram handoff for collabs, refunds, host requests or bot handoff; skips self-serve quotes/bookings", () => {
  assert.equal(igNeedsOwnerHandoff(["hello"], "Welcome!"), false);
  assert.equal(igNeedsOwnerHandoff(["What is the price for Dec 20-22?"], "Total for 2 nights is ₹8,000."), false);
  assert.equal(igNeedsOwnerHandoff(["Yes book it, Riya 9876543210"], "Your hold is ready! Advance ₹4,000."), false);
  assert.equal(igNeedsOwnerHandoff(["Hi Sourja, Soumya this side. Is the roof open for my dogs?"], "Yes, it is!"), false);
  assert.equal(igNeedsOwnerHandoff(["Hi Sourja, can I talk to the host?"], "Sure!"), true);
  assert.equal(igNeedsOwnerHandoff(["hello"], null), true);
  assert.equal(igNeedsOwnerHandoff(["I need a refund"], "Let me check."), true);
  assert.equal(igNeedsOwnerHandoff(["Interested in a reel collab"], "Thanks!"), true);
  assert.equal(igNeedsOwnerHandoff(["hello"], "Our host Sourja will help shortly."), true);
});

test("owner Reel insight is only read from allowed owner ids and returns the caption", () => {
  const owner = "17841412431316306";
  const reelRow = { direction: "in", msgType: "attachment", bodyText: "ig_reel A sunset stay at the villa" };
  assert.equal(ownerReelInsight("other", [owner], [reelRow]), null);
  assert.equal(ownerReelInsight(owner, [], [reelRow]), null);
  assert.equal(ownerReelInsight(owner, [owner], [{ direction: "echo", msgType: "attachment", bodyText: "ig_reel x" }]), null);
  assert.equal(ownerReelInsight(owner, [owner], [{ direction: "in", msgType: "text", bodyText: "ig_reel x" }]), null);
  assert.equal(ownerReelInsight(owner, [owner], [{ direction: "in", msgType: "attachment", bodyText: "image x" }]), null);
  assert.equal(ownerReelInsight(owner, [owner], [{ direction: "in", msgType: "attachment", bodyText: "ig_reel" }]), null);
  assert.equal(ownerReelInsight(owner, [owner], [reelRow]), "A sunset stay at the villa");
});

test("first creator reply is one humane message: greeting + ask, no AI line, no double thanks", () => {
  const ask = collabAskHandle("instagram");
  const pieces = composeReply(ask, true, COLLAB_INTRO);
  assert.equal(pieces.length, 1);
  const msg = pieces[0]!;
  assert.ok(msg.startsWith("Hi, this is the Raj Kuthir Marketing Team") && msg.includes("rajkuthirhomestays.casa"));
  assert.ok(msg.includes("Instagram handle") && msg.includes("Insights"));
  assert.ok(!/\bAI\b|assistant|Thank you for reaching out/i.test(msg));
  assert.equal(msg.match(/thank/gi)?.length, 1);
  assert.ok(!/barter|off-peak|#collab|discount|free stay/i.test(msg));
  assert.ok(!/\bAI\b|assistant/i.test(INTRO));
});

test("Instagram on the WhatsApp engine: Hermes routes each turn, Claude backs it up, only Instagram's differences are sent", () => {
  assert.deepEqual(selectIgModelOrder(false, true), ["ig-hermes", "ig-hermes", "hermes-agent"]);
  assert.deepEqual(selectIgModelOrder(true, true), ["ig-hermes", "ig-hermes", "hermes-agent"]);
  const p = igSharedPrompt({ igsid: "19001", canHold: true, canOffer: false });
  assert.ok(p.includes("[Instagram guest id: 19001]"));
  assert.ok(p.includes("directOffers=off, bookingHold=on"));
  assert.ok(p.includes("start_ig_stay_booking"));
  // Rates, deposit and house rules come from Hermes's own rules, never a second copy here.
  assert.ok(!/2,500|deposit|check-in/i.test(p));
});

test("an unsent message is neither history nor an answer, so the guest's message waits again", () => {
  const at = (m: number) => new Date(now.getTime() + m * 60_000);
  const rows = [
    { direction: "in", msgType: "text", bodyText: "Lemme know for 20-22 Dec", media: null, createdAt: at(0) },
    { direction: "echo", msgType: "deleted", bodyText: null, media: null, createdAt: at(1) },
  ];
  assert.deepEqual(buildChat(rows), [{ role: "user", content: "Lemme know for 20-22 Dec" }]);
});


test("after the holding line the guest's message is still open, with the whole chat and a note that the line went out", async () => {
  const { HERMES_ERROR_HANDOFF_TEXT } = await import("./ai-retry-rules.ts");
  const { HOLDING_NOTE } = await import("./ig-bridge-rules.ts");
  const at = new Date("2026-12-21T15:00:00Z");
  const row = (direction: string, bodyText: string) => ({ direction, msgType: "text", bodyText, media: null, createdAt: at });
  const chat = buildChat([row("in", "hi"), row("echo", "Hello! How can I help?"), row("in", "how do I pay the deposit?"), row("echo", HERMES_ERROR_HANDOFF_TEXT)]);
  assert.deepEqual(chat, [
    { role: "user", content: "hi" },
    { role: "assistant", content: "Hello! How can I help?" },
    { role: "user", content: `how do I pay the deposit?\n\n${HOLDING_NOTE}` },
  ]);
  // Once a real answer follows, nothing is pending.
  assert.equal(buildChat([row("in", "how do I pay?"), row("echo", HERMES_ERROR_HANDOFF_TEXT), row("echo", "Here is the link.")]), null);
});

test("a gave-up error from the engine is never sent to an Instagram guest, as on WhatsApp", () => {
  assert.deepEqual(sanitizeIgModelReply("API call failed after 3 retries: signature mismatch"), { ok: false, reason: "error" });
  assert.deepEqual(sanitizeIgModelReply("Billing or credits exhausted: top up"), { ok: false, reason: "error" });
});

test("when Hermes takes an Instagram chat back, our host's reply is in the chat it reads", () => {
  const at = new Date("2026-12-21T15:00:00Z");
  const row = (direction: string, bodyText: string) => ({ direction, msgType: "text", bodyText, media: null, createdAt: at });
  const chat = buildChat([row("in", "Can we check in early?"), row("echo", "Yes, from 10 AM for Rs 300."), row("in", "Great, how do I pay that?")]);
  assert.deepEqual(chat, [
    { role: "user", content: "Can we check in early?" },
    { role: "assistant", content: "Yes, from 10 AM for Rs 300." },
    { role: "user", content: "Great, how do I pay that?" },
  ]);
});

test("igCollabEngineRuns: the shared engine keeps creator chats only while the hosting offer switch is on", () => {
  assert.equal(igCollabEngineRuns(true, false, false), true);
  assert.equal(igCollabEngineRuns(true, true, false), false);
  assert.equal(igCollabEngineRuns(true, true, true), true);
  assert.equal(igCollabEngineRuns(false, true, true), false);
});

test("igCollabRouteNote names the path and every switch behind it", () => {
  assert.equal(
    igCollabRouteNote({ engine: false, shared: true, collab: true, offer: false, state: null }),
    "Hermes (passes to host, no offer) · WhatsApp engine for Instagram on · collab deals on · hosting offer off · engine state new",
  );
  assert.match(igCollabRouteNote({ engine: true, shared: true, collab: true, offer: true, state: "offered" }), /^offer engine · .* engine state offered$/);
});

test("settleWaitMs: a burst of messages waits for the pause, a quiet chat answers at once", () => {
  const now = 1_000_000;
  assert.equal(settleWaitMs(null, now), 0);
  assert.equal(settleWaitMs(new Date(now - 2_000), now, 8_000), 6_000);
  assert.equal(settleWaitMs(new Date(now - 60_000), now, 8_000), 0);
  assert.equal(settleWaitMs(new Date(now + 5_000), now, 8_000), 8_000);
});
