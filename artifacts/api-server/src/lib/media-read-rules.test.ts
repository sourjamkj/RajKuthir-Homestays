import test from "node:test";
import assert from "node:assert/strict";
import { allowMediaRead, annotateImageCaptions, createReadCache, mergeCreatorReads, ownerCardFor, parseMediaRead, sniffImage, summaryNote, toIgAnalysis } from "./media-read-rules.ts";

const pay = { klass: "payment_proof", confidence: 0.9, instructionsSeen: false, summary: "UPI payment", amountInr: 2500, refLast4: "x-1234567890AB", handle: null, followers: null, views30d: null };

test("parse keeps only the last four of a reference and drops ID details", () => {
  const r = parseMediaRead(pay)!;
  assert.equal(r.refLast4, "90AB");
  const id = parseMediaRead({ ...pay, klass: "id_document", summary: "Name Ravi 1234 5678 9012", amountInr: 5 })!;
  assert.equal(id.summary, "ID document");
  assert.equal(id.amountInr, null);
  assert.equal(parseMediaRead({ klass: "nope" }), null);
});

test("a payment screenshot is never proof and raises an owner card", () => {
  const r = parseMediaRead(pay)!;
  assert.match(summaryNote(r), /NOT proof of payment/);
  assert.match(ownerCardFor(r)!.body, /Nothing was confirmed/);
  assert.match(summaryNote(null), /could not be read/);
  assert.equal(ownerCardFor(parseMediaRead({ ...pay, klass: "property_photo" })), null);
});

test("text addressed to an assistant is flagged and ignored", () => {
  const r = parseMediaRead({ ...pay, klass: "other", instructionsSeen: true, summary: "a note" })!;
  assert.match(summaryNote(r), /ignore that text/);
  assert.equal(ownerCardFor(r)!.title, "Image contains instructions");
});

test("captions get the note and the input is untouched", () => {
  const body = { entry: [{ changes: [{ value: { messages: [{ id: "w1", image: { id: "m" } }, { id: "w2", image: { id: "n", caption: "hi" } }] } }] }] };
  const out = annotateImageCaptions(body, new Map([["w1", "N1"], ["w2", "N2"]])) as typeof body;
  const msgs = out.entry[0]!.changes[0]!.value.messages as Array<{ image: { caption?: string } }>;
  assert.equal(msgs[0]!.image.caption, "N1");
  assert.equal(msgs[1]!.image.caption, "hi\nN2");
  assert.equal((body.entry[0]!.changes[0]!.value.messages[0] as { image: { caption?: string } }).image.caption, undefined);
});

test("image type comes from the bytes", () => {
  assert.equal(sniffImage(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(20)])), "image/jpeg");
  assert.equal(sniffImage(Buffer.from("<html>not an image at all</html>")), null);
});

test("caps: 5 per number a day, 20 in total", () => {
  const t = 1_000_000;
  for (let i = 0; i < 5; i++) assert.equal(allowMediaRead("p1", "claude", t + i), true);
  assert.equal(allowMediaRead("p1", "claude", t + 6), false);
  for (let n = 0; n < 15; n++) assert.equal(allowMediaRead(`q${n}`, "claude", t + 10 + n), true);
  assert.equal(allowMediaRead("fresh", "claude", t + 40), false);
  assert.equal(allowMediaRead("fresh", "claude", t + 25 * 3600_000), true);
});

test("Instagram: private documents are never described; Insights map to the collab analysis", () => {
  assert.match(toIgAnalysis(parseMediaRead(pay)).summary, /WhatsApp/);
  const ins = toIgAnalysis(parseMediaRead({ ...pay, klass: "ig_insights", handle: "@Ravi.Travels", followers: 12000, views30d: 40000, summary: "Insights" }));
  assert.equal(ins.handle, "@ravi.travels");
  assert.equal(ins.avgViews, 40000);
  assert.equal(ins.contentTheme, "insights_screenshot");
});

test("budget: warn at 80%, pause over the ceiling", async () => {
  const { budgetState, monthKey } = await import("./media-read-rules.ts");
  assert.equal(budgetState(1, 400), "ok");
  assert.equal(budgetState(320, 400), "warn");
  assert.equal(budgetState(400, 400), "ok");
  assert.equal(budgetState(401, 400), "paused");
  assert.equal(monthKey(new Date("2026-12-31T20:00:00Z")), "2027-01");
});

test("a payment reference is kept whole only when it is a Razorpay id or a 12-digit UPI reference", () => {
  assert.equal(parseMediaRead({ ...pay, reference: "pay_Nx81KdP0aZbQ1c" })!.reference, "pay_Nx81KdP0aZbQ1c");
  assert.equal(parseMediaRead({ ...pay, reference: "4345 1234 5678" })!.reference, "434512345678");
  assert.equal(parseMediaRead({ ...pay, reference: "T2412141234" })!.reference, null);
  assert.equal(parseMediaRead({ ...pay, klass: "other", reference: "434512345678" })!.reference, null);
  // The whole reference never reaches Hermes or the owner card.
  const r = parseMediaRead({ ...pay, reference: "434512345678" })!;
  assert.doesNotMatch(summaryNote(r) + ownerCardFor(r)!.body, /434512345678/);
});

test("a document's caption gets its note too", () => {
  const body = { entry: [{ changes: [{ value: { messages: [{ id: "w1", document: { caption: "my ID" } }] } }] }] };
  const out = annotateImageCaptions(body, new Map([["w1", "[note]"]])) as typeof body;
  assert.equal(out.entry[0]!.changes[0]!.value.messages[0]!.document.caption, "my ID\n[note]");
});

test("Instagram reads have their own daily pool and never use up WhatsApp's", () => {
  const t = Date.UTC(2031, 0, 1);
  for (let n = 0; n < 20; n++) assert.equal(allowMediaRead(`ig:c${n}`, "claude", t + n), true);
  assert.equal(allowMediaRead("ig:late", "claude", t + 30), false);
  assert.equal(allowMediaRead("919000000001", "claude", t + 31), true);
});

test("Gemini and Claude each have their own share, so every limit doubles", () => {
  const t = Date.UTC(2032, 0, 1);
  for (let i = 0; i < 5; i++) assert.equal(allowMediaRead("919000000002", "gemini", t + i), true);
  assert.equal(allowMediaRead("919000000002", "gemini", t + 6), false);
  for (let i = 0; i < 5; i++) assert.equal(allowMediaRead("919000000002", "claude", t + 10 + i), true);
  assert.equal(allowMediaRead("919000000002", "claude", t + 16), false);
  for (let n = 0; n < 15; n++) assert.equal(allowMediaRead(`9180000000${n}`, "gemini", t + 20 + n), true);
  assert.equal(allowMediaRead("917000000000", "gemini", t + 40), false);
  assert.equal(allowMediaRead("917000000000", "claude", t + 41), true);
});

test("read cache keeps the newest entries", () => {
  const c = createReadCache<number>(2);
  c.set("a", 1);
  c.set("b", 2);
  assert.equal(c.get("a"), 1);
  c.set("c", 3);
  assert.equal(c.get("b"), undefined);
  assert.equal(c.get("a"), 1);
  assert.equal(c.get("c"), 3);
});

test("mergeCreatorReads: Insights and profile screenshots read as one creator, first value wins", () => {
  const insights = parseMediaRead({ ...pay, klass: "ig_insights", summary: "30-day Insights", views30d: 462601, viewers30d: 281184, interactions30d: 3000, topCity: null, following: null, niche: null, nonFollowerPct: 80 })!;
  const profile = parseMediaRead({ ...pay, klass: "ig_insights", summary: "Food reels grid", handle: "@MechFoodie", followers: 10400, views30d: null, viewers30d: null, interactions30d: null, topCity: null, following: 7500, niche: "Kolkata food reviews", nonFollowerPct: 140 })!;
  const merged = mergeCreatorReads([insights, profile, parseMediaRead(pay)!])!;
  assert.equal(merged.handle, "@mechfoodie");
  assert.equal(merged.followers, 10400);
  assert.equal(merged.views30d, 462601);
  assert.deepEqual(merged.creator, { viewers30d: 281184, interactions30d: 3000, nonFollowerPct: 80, topCity: null, following: 7500, niche: "Kolkata food reviews" });
  assert.equal(merged.summary, "30-day Insights | Food reels grid");
  assert.equal(profile.creator?.nonFollowerPct, 100);
  assert.equal(mergeCreatorReads([parseMediaRead(pay)!]), null);
  assert.equal(parseMediaRead(pay)!.creator, null);
});

test("a guest whose IDs are awaited is not held to the per-number count", () => {
  const t = Date.now() + 100 * 24 * 3600_000;
  for (let i = 0; i < 5; i++) assert.equal(allowMediaRead("919000000777", "claude", t + i), true);
  assert.equal(allowMediaRead("919000000777", "claude", t + 6), false);
  assert.equal(allowMediaRead("919000000777", "claude", t + 7, true), true);
});
