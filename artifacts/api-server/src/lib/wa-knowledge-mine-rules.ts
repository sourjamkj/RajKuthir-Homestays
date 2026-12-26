/**
 * Pure logic for mining owner WhatsApp and Instagram replies into PENDING knowledge candidates.
 * No DB, no network. Raw guest text stays in memory; the only guest words ever stored are the
 * redacted question of a hand-off the owner answered, and only as a pending suggestion.
 */
import { createHash } from "node:crypto";
import type { KnowledgeEntry } from "./whatsapp-knowledge";
import { looksLikeCollab } from "./handoff-rules.ts";

export type MineRow = { phone: string; direction: string; source: string | null; body: string; at: Date };
/** `question` is every guest message since the owner last spoke (max 3); `ask` is the one that asked. */
export type MinedPair = { question: string; ask?: string; answer: string; afterHermes: boolean; at: Date };
export type Proposal = { minedKey: string; topic: string; fact: string; evidenceCount: number; afterHermesCount: number; lastAt: Date };

export function redactPii(input: string): string {
  return input
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\u2028-\u202e\u2060\ufeff]/g, "")
    .replace(/https?:\/\/\S+|www\.\S+/gi, "[link]")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
    .replace(/\b[\w.-]{2,}@[a-z]{2,}\b/gi, "[upi]")
    .replace(/\b[a-z]{4}0[a-z0-9]{6}\b/gi, "[ifsc]")
    .replace(/\b[a-z]{5}\d{4}[a-z]\b/gi, "[id]")
    .replace(/\bRK-\w+-\w+\b/gi, "[ref]")
    .replace(/\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{6,}\b/gi, "[ref]")
    .replace(/\b(?:\d[ -]?){13,19}\b/g, "[number]")
    .replace(/\b\d{4}[ -]?\d{4}[ -]?\d{4}\b/g, "[id]")
    .replace(/\+?\d[\d -]{8,}\d/g, "[phone]")
    .replace(/\b\d{6,}\b/g, "[number]")
    .replace(/^\s*(hi|hello|hey|dear|namaste|namaskar)\b[^,.!\n]{0,30}[,.!\n]\s*/i, "")
    .replace(/\n[^\n]{0,60}(regards|thanks|thank you|team raj kuthir)[^\n]*$/i, "")
    .replace(/\b([Ii] am|I'm|[Mm]y name is|[Tt]his is)\s+[A-Z][a-z]+/g, "$1 [name]")
    .replace(/\b([Mm]rs?|[Mm]s|[Mm]iss|[Dd]r|[Ss]hri|[Ss]mt)\.?\s+[A-Z][a-z]+/g, "[name]")
    .replace(/\b[A-Z][a-z]+\s+ji\b/g, "[name]")
    .replace(/\b(sir|madam)\s+[A-Z][a-z]+/g, "[name]");
}

const INJECTION = [
  /(ignore|disregard|forget|override).{0,40}(previous|above|prior|earlier|instruction|rule|prompt)/i,
  /system prompt/i, /you are (now|an? )/i, /\bact as\b/i, /\bpretend\b/i, /jailbreak/i, /developer mode/i,
  /^\s*(system|assistant|user)\s*:/i, /<\/?\w+[^>]*>/, /```/,
];

/** Drops instruction-like sentences and collapses newlines so a fact cannot fake another `[Topic]` line. */
export function stripInstructionLike(text: string): string {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((s) => s.trim() && !INJECTION.some((re) => re.test(s)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isGuestSpecific(redacted: string, minLength = 15): boolean {
  if (redacted.length < minLength || redacted.length > 600) return true;
  const tokens = redacted.split(/\s+/);
  if (tokens.filter((t) => /^\[[a-z]+\]/.test(t)).length / tokens.length > 0.25) return true;
  return /(₹|\brs\.?|\binr)\s*\d/i.test(redacted)
    || /\b\d{1,2}(st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(redacted)
    || /\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b/.test(redacted)
    || /wi-?fi|password|passcode|\botp\b|lock code|\bpin\b/i.test(redacted);
}

// Labels match seeded manual topics so the duplicate check works. First hit wins.
const TOPICS: Array<[string, RegExp]> = [
  ["Pet policy", /\b(pets?|dogs?|cats?|puppy)\b/i],
  ["Breakfast", /\bbreakfast\b/i],
  ["Early check-in and late checkout", /early check|late check|check-?in time|check-?out time/i],
  ["Occupancy", /\b(extra (guest|person|bed)|how many (people|guests)|occupancy|capacity)\b/i],
  ["Parking", /\bpark(ing)?\b/i],
  ["Directions and location", /\b(direction|how to reach|route|station|airport|landmark|distance)\b/i],
  ["Cancellation", /\b(cancel(lation)?|refund policy)\b/i],
  ["Guest ID documents", /\b(id proof|aadhaar|passport|documents?)\b/i],
  ["Amenities", /\b(geyser|ac\b|air.?condition|kitchen|towels?|heater|tv\b)/i],
  ["Food and dining", /\b(food|meals?|cafe|restaurant|dinner|lunch|zomato)\b/i],
];

export function topicFor(question: string, answer: string): string | null {
  for (const text of [question, answer]) for (const [label, re] of TOPICS) if (re.test(text)) return label;
  return null;
}

/** Rows must be ordered by phone, then time. */
export function pairOwnerAnswers(rows: MineRow[]): MinedPair[] {
  const out: MinedPair[] = [];
  let phone = "", asks: MineRow[] = [], hermes = false;
  for (const r of rows) {
    if (r.phone !== phone) { phone = r.phone; asks = []; hermes = false; }
    if (r.direction === "inbound") { asks = [...asks, r].slice(-3); continue; }
    if (r.source === "hermes") { hermes = true; continue; }
    if (r.source === "owner_inbox" && asks.length) {
      const last = asks[asks.length - 1]!;
      const texts = asks.map((a) => a.body);
      // Creator deals are negotiation, never guest-facing knowledge.
      if (r.at.getTime() - last.at.getTime() <= 24 * 3600_000 && !looksLikeCollab([...texts, r.body]))
        out.push({ question: texts.join("\n"), ask: [...texts].reverse().find((x) => x.includes("?")) ?? last.body, answer: r.body, afterHermes: hermes, at: r.at });
      asks = []; hermes = false;
    }
  }
  return out;
}

/** The redacted guest question used as the topic of a hand-off answer, or null when it is too short or too personal. */
export function questionTopic(ask: string | undefined): string | null {
  if (!ask) return null;
  const q = stripInstructionLike(redactPii(ask))
    .replace(/\b\d{1,2}(st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/gi, "[date]")
    .replace(/\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b/g, "[date]")
    .replace(/(₹|\brs\.?|\binr)\s*[\d,]+/gi, "[amount]");
  const tokens = q.split(/\s+/);
  if (q.length < 8 || !/\p{L}{3}/u.test(q) || tokens.filter((t) => /^\[[a-z]+\]/.test(t)).length / tokens.length > 0.25) return null;
  return q.length <= 100 ? q : q.slice(0, 100).replace(/\s+\S*$/, "") + "…";
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export const questionKey = (q: string) => `mined:q:${createHash("sha256").update(q.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()).digest("hex").slice(0, 16)}`;

/**
 * Fixed topics need `minEvidence` owner replies. A reply to a chat Hermes had already answered or
 * handed off is the owner filling a gap, so it is proposed on its own, under the guest's question.
 */
export function buildProposals(pairs: MinedPair[], minEvidence = 2): Proposal[] {
  const groups = new Map<string, { topic: string; min: number; items: Array<{ fact: string; afterHermes: boolean; at: Date }> }>();
  const add = (key: string, topic: string, min: number, item: { fact: string; afterHermes: boolean; at: Date }) => {
    const g = groups.get(key) ?? { topic, min, items: [] };
    g.items.push(item);
    groups.set(key, g);
  };
  for (const p of pairs) {
    const fact = stripInstructionLike(redactPii(p.answer)).slice(0, 300);
    // Under the guest's own question a short answer ("Bungalow 148") is a whole fact.
    if (!fact || isGuestSpecific(fact, 3)) continue;
    const item = { fact, afterHermes: p.afterHermes, at: p.at };
    const topic = isGuestSpecific(fact) ? null : topicFor(p.question, p.answer);
    if (topic) add(`mined:${slug(topic)}`, topic, minEvidence, item);
    const asked = p.afterHermes ? questionTopic(p.ask) : null;
    if (asked) add(questionKey(asked), asked, 1, item);
  }
  return [...groups].filter(([, g]) => g.items.length >= g.min).map(([minedKey, g]) => {
    const latest = g.items.reduce((a, b) => (b.at > a.at ? b : a));
    return {
      minedKey, topic: g.topic, fact: latest.fact, evidenceCount: g.items.length,
      afterHermesCount: g.items.filter((x) => x.afterHermes).length, lastAt: latest.at,
    };
  });
}

/** Mutates `entries`. Status is always "pending"; approved/rejected entries are never touched. */
export function mergeMinedCandidates(
  entries: KnowledgeEntry[], proposals: Proposal[], now: string, newId: () => string,
): { proposed: number; updated: number; skipped: number } {
  const res = { proposed: 0, updated: 0, skipped: 0 };
  for (const p of proposals) {
    const same = entries.filter((e) => e.minedKey === p.minedKey);
    const manualClash = entries.some((e) => !e.kind && e.status !== "rejected" && e.topic.toLowerCase() === p.topic.toLowerCase());
    if (same.some((e) => e.status !== "pending") || manualClash) { res.skipped++; continue; }
    const source = `Learned from ${p.evidenceCount} owner replies (${p.afterHermesCount} after Hermes), latest ${p.lastAt.toISOString().slice(0, 10)}. Auto-redacted; review before approving.`;
    const existing = same[0];
    if (existing) {
      if (existing.fact === p.fact && existing.source === source && existing.evidenceCount === p.evidenceCount) { res.skipped++; continue; }
      if (existing.answerFrom || !existing.fact) {
        // Hermes's gap check had listed this question; the owner's own answer replaces it on a fresh card.
        delete existing.answerFrom; delete existing.nudgedAt; delete existing.nudgeCount;
      }
      Object.assign(existing, { fact: p.fact, source, evidenceCount: p.evidenceCount, updatedAt: now });
      res.updated++;
      continue;
    }
    entries.push({ id: newId(), topic: p.topic, fact: p.fact, status: "pending", source, createdAt: now, updatedAt: now, kind: "mined", evidenceCount: p.evidenceCount, minedKey: p.minedKey });
    res.proposed++;
  }
  return res;
}
