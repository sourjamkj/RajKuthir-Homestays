/**
 * Pure rules for Hermes answering Instagram DMs (no database, network or logger).
 * Instagram runs on NVIDIA Nemotron by default (with optional Claude failover) and never shows a link:
 * the model's text is stripped of URLs and the plain site name is added by us, once per conversation,
 * together with the introduction.
 */

import { splitByBytes, stripUrls } from "./ig-rules.ts";
import { looksLikeCollab } from "./handoff-rules.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
export const HISTORY_MAX = 20;
export const MAX_PIECES = 3;
const MAX_FACTS_CHARS = 2500;
/** Loop guard: more bot-account messages than this in an hour in one chat and we stop replying. */
export const MAX_SENDS_PER_HOUR = 10;

export type IgModelAlias = "ig-nemotron" | "hermes-agent";

export const INTRO =
  "Hello, and thank you for messaging Raj Kuthir Homestays – Sobuj Potro. I'm the AI assistant of our private villa with an attached café on campus in Santiniketan. You can book directly at rajkuthirhomestays.casa";

/** Channel rules for the model. Server-owned, so a creator's message can never edit them. */
export const IG_SYSTEM_PROMPT = [
  "You are answering an Instagram direct message for Raj Kuthir Homestays – Sobuj Potro, a private villa with an attached café on campus in Santiniketan. This is Instagram, not WhatsApp.",
  "Write plain text only: no links, no buttons, no markdown, at most 600 characters. Never write a web address; the system adds the site name when needed.",
  "Never say, guess or hint which AI model, provider or company powers you (never name Claude, Anthropic, Nemotron, NVIDIA, OpenAI, GPT, Gemini or Llama).",
  "Do not introduce yourself and do not mention the booking website: the system already does that once per conversation.",
  "Booking, payment and exact live quotes are handled by our host or on our website: for those say our host Sourja will help shortly and point to the website by name only if the system has not already.",
  "Never decline or turn anyone away. If someone assumes we are only a café, warmly say we are a private villa with an attached café on campus, then carry on.",
  "Creators, influencers, collaboration, barter, reels, followers or Insights screenshots: reply only with thanks, ask for their Instagram handle and screenshots of their Instagram Insights for the last 30 days (if not already clear), and say our host will review and get back to them. Never state, hint at or discuss any term: stays, meals, cash, discounts, dates, deliverables, labels, limits or who decides.",
  "If a guest sends a Reel, image or story reply without enough text context, greet them warmly, acknowledge what they sent, and invite them to share how we can help (or dates/guest count if looking to stay).",
  "Never open links or files. Never mention Google reviews. Never invent facts. Every stay needs a Rs 2,500 refundable security deposit if you mention deposits.",
].join("\n");

export function igSystemPromptWithFacts(approvedFacts: string): string {
  const facts = approvedFacts.trim().slice(0, MAX_FACTS_CHARS);
  return facts ? `${IG_SYSTEM_PROMPT}\n\nOwner-approved property facts:\n${facts}` : IG_SYSTEM_PROMPT;
}

export function selectIgModelOrder(claudeFailover: boolean): readonly IgModelAlias[] {
  return claudeFailover ? ["ig-nemotron", "hermes-agent"] : ["ig-nemotron"];
}

export type IgChatRow = { direction: string; msgType: string; bodyText: string | null };
export type ChatMessage = { role: "user" | "assistant"; content: string };

function chatContentOf(row: IgChatRow): string | null {
  if (row.msgType === "deleted" || row.msgType === "unsupported") return null;
  const raw = row.bodyText?.trim() ?? "";
  if (row.msgType === "text") return raw || null;
  if (row.msgType === "story_reply") return raw ? `[Story reply] ${raw}` : "[Guest replied to a story]";
  if (row.msgType === "attachment") {
    if (/ig_reel|\breel\b/i.test(raw)) return `[Guest sent an Instagram Reel: ${raw}]`;
    if (/^image\b/i.test(raw)) return `[Guest sent an image attachment${raw.length > 5 ? `: ${raw}` : " (could be Insights screenshots if discussing collaboration)"}]`;
    return `[Guest sent an attachment${raw ? `: ${raw}` : ""}]`;
  }
  return raw || null;
}

/**
 * The history sent to the model, oldest first, merged so roles alternate. Accepts text,
 * story replies and attachments (e.g. Reels/images) from the guest; null when already answered.
 */
export function buildChat(rowsOldestFirst: IgChatRow[]): ChatMessage[] | null {
  const last = rowsOldestFirst[rowsOldestFirst.length - 1];
  if (!last || last.direction !== "in" || !chatContentOf(last)) return null;
  const chat: ChatMessage[] = [];
  for (const r of rowsOldestFirst.slice(-HISTORY_MAX)) {
    const text = chatContentOf(r);
    if (!text) continue;
    const role = r.direction === "in" ? "user" : "assistant";
    const prev = chat[chat.length - 1];
    if (prev && prev.role === role) prev.content += `\n${text}`;
    else chat.push({ role, content: text });
  }
  while (chat[0]?.role === "assistant") chat.shift();
  return chat.length ? chat : null;
}

/** Intro once per conversation; again only when the chat was silent for 24 h before this message. */
export function needsIntro(introSentAt: Date | null, previousMessageAt: Date | null, now: Date = new Date()): boolean {
  if (!introSentAt) return true;
  return previousMessageAt !== null && now.getTime() - previousMessageAt.getTime() >= DAY_MS;
}

const IG_NOTICE_START = /^(?:⚠|⛔|♻|◐|⏳|⚡|⏩|📬|❌|✕|🚫|🔒|🔄)/u;
const IG_ERROR_TEXT = /check gateway logs|traceback \(most recent|\bexception\b|error code:|\bHTTP [45]\d\d\b|provider (failed|error|authentication)|rate limit|context (length|window)|invalid_request_error/i;
const IG_MODEL_NAME = /\b(claude|anthropic|nemotron|nvidia|openai|chatgpt|gpt-?\d|gemini|llama)\b/i;
const IG_NO_MODEL_REPLY = "I'm the AI assistant for Raj Kuthir Homestays – Sobuj Potro. I can't share details about the technology behind me. Can I help with staying with us or our dates?";

export function sanitizeIgModelReply(modelText: string): { ok: true; text: string } | { ok: false; reason: "empty" | "escalate" | "error" } {
  const trimmed = modelText.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  if (trimmed.toUpperCase() === "ESCALATE") return { ok: false, reason: "escalate" };
  if (IG_NOTICE_START.test(trimmed) || IG_ERROR_TEXT.test(trimmed)) return { ok: false, reason: "error" };
  if (IG_MODEL_NAME.test(trimmed)) return { ok: true, text: IG_NO_MODEL_REPLY };
  return { ok: true, text: trimmed };
}

/** The DM pieces to send (each within Instagram's byte limit), or [] if the model gave nothing usable. */
export function composeReply(modelText: string, withIntro: boolean): string[] {
  const safe = sanitizeIgModelReply(modelText);
  if (!safe.ok) return [];
  const body = stripUrls(safe.text).replace(/\*\*|__|`/g, "").trim();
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
