/**
 * Pure rules for Hermes answering Instagram DMs (no database, network or logger).
 * Instagram is Claude-only and never shows a link: the model's text is stripped of URLs and the
 * plain site name is added by us, once per conversation, together with the introduction.
 */

import { splitByBytes, stripUrls } from "./ig-rules.ts";
import { looksLikeCollab } from "./handoff-rules.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
export const HISTORY_MAX = 20;
export const MAX_PIECES = 3;
/** Loop guard: more bot-account messages than this in an hour in one chat and we stop replying. */
export const MAX_SENDS_PER_HOUR = 10;

export const INTRO =
  "Hello, and thank you for messaging Raj Kuthir Homestays – Sobuj Potro. I'm the AI assistant of our private villa with an attached café on campus in Santiniketan. You can book directly at rajkuthirhomestays.casa";

/** Channel rules for the model. Server-owned, so a creator's message can never edit them. */
export const IG_SYSTEM_PROMPT = [
  "You are answering an Instagram direct message for Raj Kuthir Homestays – Sobuj Potro, a private villa with an attached café on campus in Santiniketan. This is Instagram, not WhatsApp.",
  "Write plain text only: no links, no buttons, no markdown, at most 600 characters. Never write a web address; the system adds the site name when needed.",
  "Do not introduce yourself and do not mention the booking website: the system already does that once per conversation.",
  "Use only the guest tools; booking, payment and quotes are not available here, so for those say our host will help and point to the website by name only if the system has not already.",
  "Never decline or turn anyone away. If someone assumes we are only a café, warmly say we are a private villa with an attached café on campus, then carry on.",
  "Creators, influencers, collaboration, barter, reels, followers: reply only with thanks, ask for their Instagram handle and screenshots of their Instagram Insights for the last 30 days, and say our host will review and get back to them. Never state, hint at or discuss any term: stays, meals, cash, discounts, dates, deliverables, labels, limits or who decides.",
  "Never open links or files. Never mention Google reviews. Never invent facts. Every stay needs a Rs 2,500 refundable security deposit if you mention deposits.",
].join("\n");

export type IgChatRow = { direction: string; msgType: string; bodyText: string | null };
export type ChatMessage = { role: "user" | "assistant"; content: string };

/**
 * The text history sent to the model, oldest first, merged so roles alternate. Null when the newest
 * row is not a text message from the guest (already answered, or an attachment we cannot read).
 */
export function buildChat(rowsOldestFirst: IgChatRow[]): ChatMessage[] | null {
  const last = rowsOldestFirst[rowsOldestFirst.length - 1];
  if (!last || last.direction !== "in" || last.msgType !== "text" || !last.bodyText?.trim()) return null;
  const chat: ChatMessage[] = [];
  for (const r of rowsOldestFirst.slice(-HISTORY_MAX)) {
    const text = r.bodyText?.trim();
    if (r.msgType !== "text" || !text) continue;
    const role = r.direction === "in" ? "user" : "assistant";
    const prev = chat[chat.length - 1];
    if (prev && prev.role === role) prev.content += `\n${text}`;
    else chat.push({ role, content: text });
  }
  while (chat[0]?.role === "assistant") chat.shift();
  return chat;
}

/** Intro once per conversation; again only when the chat was silent for 24 h before this message. */
export function needsIntro(introSentAt: Date | null, previousMessageAt: Date | null, now: Date = new Date()): boolean {
  if (!introSentAt) return true;
  return previousMessageAt !== null && now.getTime() - previousMessageAt.getTime() >= DAY_MS;
}

/** The DM pieces to send (each within Instagram's byte limit), or [] if the model gave nothing usable. */
export function composeReply(modelText: string, withIntro: boolean): string[] {
  const body = stripUrls(modelText).replace(/\*\*|__|`/g, "").trim();
  if (!body) return [];
  return splitByBytes(withIntro ? `${INTRO}\n\n${body}` : body).slice(0, MAX_PIECES);
}

const IG_HANDOFF_GUEST_RE =
  /\b(book\w*|reserv\w*|quot(?:e|es|ed|ation)|pric\w*|tariff\w*|rates?|pay\w*|upi|advance|deposit|owner|host|sourja|human|call|phone|complain\w*|refund\w*|cancel\w*)\b/i;
const IG_HANDOFF_BOT_RE = /\b(our host|sourja|help shortly|review and get back|get back to you|take over)\b/i;

/** True when Hermes could not answer or the DM asks for booking, payment, a collab, or the host. */
export function igNeedsOwnerHandoff(guestTexts: string[], botReply: string | null): boolean {
  if (botReply === null) return true;
  if (looksLikeCollab(guestTexts) || guestTexts.some((t) => IG_HANDOFF_GUEST_RE.test(t))) return true;
  return IG_HANDOFF_BOT_RE.test(botReply);
}
