/**
 * Pure logic for mining owner WhatsApp replies into PENDING knowledge candidates.
 * No DB, no network. Raw guest text is used only in memory to pick a topic and is
 * never stored; only the redacted owner answer survives, and only as pending.
 */
import type { KnowledgeEntry } from "./whatsapp-knowledge";
import { looksLikeCollab } from "./handoff-rules.ts";

export type MineRow = { phone: string; direction: string; source: string | null; body: string; at: Date };
export type MinedPair = { question: string; answer: string; afterHermes: boolean; at: Date };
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

export function isGuestSpecific(redacted: string): boolean {
  if (redacted.length < 15 || redacted.length > 600) return true;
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
  let phone = "", guest: MineRow | null = null, hermes = false;
  for (const r of rows) {
    if (r.phone !== phone) { phone = r.phone; guest = null; hermes = false; }
    if (r.direction === "inbound") { guest = r; hermes = false; continue; }
    if (r.source === "hermes") { hermes = true; continue; }
    if (r.source === "owner_inbox" && guest) {
      // Creator deals are negotiation, never guest-facing knowledge.
      if (r.at.getTime() - guest.at.getTime() <= 24 * 3600_000 && !looksLikeCollab([guest.body, r.body]))
        out.push({ question: guest.body, answer: r.body, afterHermes: hermes, at: r.at });
      guest = null; hermes = false;
    }
  }
  return out;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export function buildProposals(pairs: MinedPair[], minEvidence = 2): Proposal[] {
  const groups = new Map<string, Array<{ fact: string; afterHermes: boolean; at: Date }>>();
  for (const p of pairs) {
    const fact = stripInstructionLike(redactPii(p.answer)).slice(0, 300);
    if (!fact || isGuestSpecific(fact)) continue;
    const topic = topicFor(p.question, p.answer);
    if (!topic) continue;
    groups.set(topic, [...(groups.get(topic) ?? []), { fact, afterHermes: p.afterHermes, at: p.at }]);
  }
  return [...groups].filter(([, g]) => g.length >= minEvidence).map(([topic, g]) => {
    const latest = g.reduce((a, b) => (b.at > a.at ? b : a));
    return {
      minedKey: `mined:${slug(topic)}`, topic, fact: latest.fact, evidenceCount: g.length,
      afterHermesCount: g.filter((x) => x.afterHermes).length, lastAt: latest.at,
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
      Object.assign(existing, { fact: p.fact, source, evidenceCount: p.evidenceCount, updatedAt: now });
      res.updated++;
      continue;
    }
    entries.push({ id: newId(), topic: p.topic, fact: p.fact, status: "pending", source, createdAt: now, updatedAt: now, kind: "mined", evidenceCount: p.evidenceCount, minedKey: p.minedKey });
    res.proposed++;
  }
  return res;
}
