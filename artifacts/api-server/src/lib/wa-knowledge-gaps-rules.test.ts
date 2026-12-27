import test from "node:test";
import assert from "node:assert/strict";
import { hermesExchanges, isHeldBack, readGaps, type Source } from "./wa-knowledge-gaps-rules.ts";
import { buildProposals, mergeMinedCandidates, pairOwnerAnswers, type MineRow } from "./wa-knowledge-mine-rules.ts";
import type { KnowledgeEntry } from "./whatsapp-knowledge.ts";

const t = (m: number) => new Date(Date.UTC(2026, 11, 26, 8, m));
const row = (phone: string, direction: string, source: string | null, body: string, m: number): MineRow => ({ phone, direction, source, body, at: t(m) });
const chat = [
  row("1", "inbound", null, "What is the bungalow number?", 1), row("1", "outbound", "hermes", "Here is our map link.", 2), row("1", "outbound", "hermes", "See you soon!", 3),
];
const sources: Source[] = [{ label: "your website's facts", text: "Address: Sobuj, Dopati 148, Potro Bunglow, Bandh Nabagram." }];
const gap = (over: object) => JSON.stringify({ gaps: [{ n: 1, answer: "It's bungalow Dopati 148.", source: 1, quote: "Dopati 148", ...over }] });

test("pairs each guest question with Hermes's whole reply; collabs, owner replies and older chats are left out", () => {
  const x = hermesExchanges([
    ...chat,
    row("2", "inbound", null, "collab for my reels?", 1), row("2", "outbound", "hermes", "Thank you!", 2),
    row("3", "inbound", null, "Is there a swimming pool?", 1), row("3", "outbound", "owner_inbox", "No pool, sorry.", 2),
  ], t(0));
  assert.deepEqual(x.map((e) => [e.topic, e.reply]), [["What is the bungalow number?", "Here is our map link.\nSee you soon!"]]);
  assert.equal(hermesExchanges(chat, t(30)).length, 0);
});

test("a proposed answer is kept only when its quote is really in the source", () => {
  const x = hermesExchanges(chat, t(0));
  const read = (over: object) => readGaps(gap(over), x, sources)[0]!;
  assert.deepEqual([read({}).fact, read({}).answerFrom], ["It's bungalow Dopati 148.", "your website's facts"]);
  assert.deepEqual([read({ quote: "Dopati 184" }).fact, read({ quote: "Dopati 184" }).answerFrom], ["", undefined]);
  assert.equal(read({ quote: "" }).fact, "");
  assert.equal(read({ source: 9 }).fact, "");
  assert.equal(readGaps(gap({ n: 7 }), x, sources).length, 0);
});

test("Wi-Fi, passwords and phone numbers are never a fact", () => {
  for (const s of ["The WiFi name is X", "password is abc", "call +91 98765 43210"]) assert.equal(isHeldBack(s), true, s);
  assert.equal(isHeldBack("Dopati 148, Bandh Nabagram, Bolpur"), false);
  const x = hermesExchanges([row("1", "inbound", null, "What is the wifi password?", 1), row("1", "outbound", "hermes", "After the deposit.", 2)], t(0));
  assert.equal(readGaps(gap({}), x, sources).length, 0);
});

test("the owner's own short answer replaces the open question on a fresh card", () => {
  const g = readGaps(gap({ answer: "", quote: "", source: 0 }), hermesExchanges(chat, t(0)), sources)[0]!;
  const entries: KnowledgeEntry[] = [{ id: "g", topic: g.topic, fact: "", status: "pending", source: "s", createdAt: "", updatedAt: "", kind: "mined", minedKey: g.key, nudgedAt: "x", nudgeCount: 2 }];
  const pairs = pairOwnerAnswers([...chat, row("1", "outbound", "owner_inbox", "Dopati 148", 9)]);
  assert.equal(mergeMinedCandidates(entries, buildProposals(pairs), "now", () => "new").updated, 1);
  assert.deepEqual([entries.length, entries[0]!.fact, entries[0]!.status, entries[0]!.nudgedAt], [1, "Dopati 148", "pending", undefined]);
});
