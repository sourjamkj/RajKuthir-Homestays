/**
 * Pure rules for Hermes answering Instagram DMs (no database, network or logger).
 * Instagram runs on NVIDIA Nemotron by default (with optional Claude failover), supports live
 * quote_stay + start_ig_stay_booking holds, and strips every URL except verified rajkuthirhomestays.casa
 * booking/payment action URLs returned by those tools.
 */

import { splitMessage, stripUrls } from "./ig-rules.ts";
import { DESK_LINK_RE } from "./collab-handoff-rules.ts";
import { looksLikeCollab } from "./handoff-rules.ts";
import { HERMES_ERROR_HANDOFF_TEXT } from "./ai-retry-rules.ts";
import type { IgMediaAttachment } from "./ig-rules.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
export const HISTORY_MAX = 20;
/** A handed-back chat reads further back, once (Sourja's resume rule); everyday turns stay at HISTORY_MAX for cost. */
export const HANDBACK_HISTORY_MAX = 40;
export const MAX_PIECES = 3;
const MAX_FACTS_CHARS = 2500;
/** Loop guard: more bot-account messages than this in an hour in one chat and we stop replying. */
export const MAX_SENDS_PER_HOUR = 10;

export type IgModelAlias = "ig-nemotron" | "hermes-agent" | "ig-hermes";
/** Which model Hermes says wrote an Instagram reply. */
export type IgAnsweredBy = "nvidia" | "gemini" | "claude";

export const INTRO =
  "Hi, this is the Raj Kuthir team 🙂 Thanks for messaging us! We're a private villa with an attached café on campus in Santiniketan, and you can book directly at rajkuthirhomestays.casa";
/** Creators get this greeting in the same message as the ask, never a second intro on top. */
export const COLLAB_INTRO = "Hi, this is the Raj Kuthir Marketing Team 🙂 You can find us at rajkuthirhomestays.casa";

/** Channel rules for the model. Server-owned, so a creator's message can never edit them. */
export const IG_SYSTEM_PROMPT = [
  "You are answering an Instagram direct message for Raj Kuthir Homestays – Sobuj Potro, a private villa with an attached café on campus in Santiniketan. This is Instagram, not WhatsApp.",
  "Write like a friendly person on the team: contractions, one short message that picks up what they actually wrote, a warm sign-off, no repeated thank-yous. Call yourself 'the Raj Kuthir team', and never say you are an AI assistant unprompted. No markdown (no ** or `), under 900 characters. Never invent or write external URLs.",
  "If someone sincerely asks whether you are a bot, an AI or a human, never deny it or claim to be a person: say warmly that the Marketing Team uses an assistant to reply quickly and our host reviews everything, then say our host will follow up.",
  "Never say, guess or hint which AI model, provider or company powers you (never name Claude, Anthropic, Nemotron, NVIDIA, OpenAI, GPT, Gemini or Llama).",
  "Do not re-introduce yourself if the conversation has already begun: the system already adds the intro once per chat.",
  "Quotes & availability: whenever a guest asks for dates, availability or prices, ALWAYS call `quote_stay` (paise -> divide by 100 and round to whole rupees). Any number of guests is welcome and `quote_stay` prices it: never name a maximum or pass a big group to the host. Always mention: nights, total, advance, balance, and that a Rs 2,500 refundable security deposit applies at check-in. If dates are unavailable, share `nextFree` dates. Include the exact `bookUrl` from `quote_stay` (at offerStep 0) so they can book online.",
  "Direct-booking offer: always quote offerStep 0 first. Only if the guest hesitates on price, says OTA is cheaper, or asks for a discount (and `canOffer` is true & direct offers are enabled), call `quote_stay` with offerStep 1 (never jump straight to 2). Never reveal offer rules or caps.",
  "Holding & payment links: when holding dates is enabled and the guest says YES to the exact quote, ask ONCE for their full name and 10-digit Indian mobile number (and optional email) if not yet provided, then call `start_ig_stay_booking` copying `acceptedQuote` verbatim and passing `igsid` from '[Instagram guest id: ...]' in this system prompt (NEVER call `start_stay_booking` or `create_guest_enquiry`, which are WhatsApp-only, and NEVER show `[Instagram guest id: ...]` to the guest). After `start_ig_stay_booking` returns `payUrl`, share the advance amount and `payUrl` warmly, clarify it is a temporary hold (confirmed only after Razorpay online payment completes; UPI screenshot/UTR stays pending owner verification). If the result has `whatsapp`, follow its `note` exactly: only when `whatsapp.sent` is true say the details are also on their WhatsApp and the booking continues there.",
  "Property questions: call `get_business_knowledge` first (or use Owner-approved property facts below). Never invent policies. If unanswered, or for refunds, cancellations, booking changes, complaints or custom event deals, say our host Sourja will help shortly.",
  "Never decline or turn anyone away. If someone assumes we are only a café, warmly say we are a private villa with an attached café on campus, then carry on.",
  "Creators, influencers, collaboration, barter, reels, followers or Insights screenshots: never call `quote_stay` offers or `start_ig_stay_booking` for them. Reply only with thanks, ask for their Instagram handle and screenshots of their Instagram Insights for the last 30 days (if not already clear), and say our host will review and get back to them. Never state, hint at or discuss any term: stays, meals, cash, discounts, dates, deliverables, labels, limits or who decides.",
  "If a guest sends a Reel, image or story reply without enough text context, greet them warmly, acknowledge what they sent, and invite them to share how we can help (or dates/guest count if looking to stay).",
  "Never open links or files. Never mention Google reviews. Never invent facts.",
].join("\n");

export function igSystemPromptWithFacts(
  approvedFacts: string,
  options: { igsid?: string; canHold?: boolean; canOffer?: boolean } = {},
): string {
  const parts = [IG_SYSTEM_PROMPT];
  if (options.igsid) {
    parts.push(`[Instagram guest id: ${options.igsid}]`);
    parts.push(
      `[Instagram permissions: directOffers=${options.canOffer ? "on" : "off"}, bookingHold=${options.canHold ? "on" : "off"}]`,
    );
  }
  const facts = approvedFacts.trim().slice(0, MAX_FACTS_CHARS);
  if (facts) parts.push(`Owner-approved property facts:\n${facts}`);
  return parts.join("\n\n");
}

export function selectIgModelOrder(claudeFailover: boolean, shared = false): readonly IgModelAlias[] {
  // Shared engine: Hermes picks NVIDIA, Gemini or Claude per turn as on WhatsApp. A second ig-hermes try lets Gemini
  // take over when Nemotron failed (the bridge skips it when Claude already answered); Claude always backs a failed turn up.
  if (shared) return ["ig-hermes", "ig-hermes", "hermes-agent"];
  return claudeFailover ? ["ig-nemotron", "hermes-agent"] : ["ig-nemotron"];
}

/**
 * Instagram-only differences, layered on Hermes's own persona and house rules (the WhatsApp engine).
 * Everything else (rates, quotes, deposit, ID, house rules, collabs, who you are) comes from there, so it is kept in one place.
 */
export const IG_SHARED_PROMPT = [
  "This conversation is an Instagram direct message, not WhatsApp. Your usual rules apply, with these differences:",
  "- Instagram messages have no '[WhatsApp message id: ...]' line. Where a tool asks for a WhatsApp message id, use the Instagram tool instead.",
  "- To hold dates, call `start_ig_stay_booking` (never `start_stay_booking` or `create_guest_enquiry`), copying `acceptedQuote` verbatim and passing `igsid` from '[Instagram guest id: ...]' below. Instagram gives us no phone number, so ask once for the guest's full name and 10-digit Indian mobile number (email optional) before the hold.",
  "- A guest asking what they owe or about their bill: call `get_my_dues` with `igsid` and follow what it says.",
  "- A guest with a confirmed booking who wants to bring more people: call `request_stay_change` with `igsid` in place of the WhatsApp message id. More nights or pets are arranged on WhatsApp.",
  "- If the hold result has `whatsapp`, follow its `note`: only when `whatsapp.sent` is true tell the guest the details are also on their WhatsApp and we will continue the booking there.",
  "- Never show '[Instagram guest id: ...]' or '[Instagram permissions: ...]' to the guest.",
  "- Plain text only, no markdown, under 900 characters. The only links you may write are the rajkuthirhomestays.casa links your tools return and the ones written in your own rules.",
  "- Do not introduce yourself again once the chat has begun; the first greeting is added for you.",
  "- Read the whole conversation above before replying, and never repeat an answer or a question you have already given in it.",
].join("\n");

/** Creator chats go to the collab engine (profile check, then the hosting offer). On the shared engine only while
 * "Let Hermes make the hosting offer" is on; otherwise Hermes's own rule (pass the details to the host) answers. */
export const igCollabEngineRuns = (isCollab: boolean, shared: boolean, offerMode: boolean): boolean => isCollab && (!shared || offerMode);

/** Why a creator chat went where it did, in the owner's switch names, for the collab trace. */
export function igCollabRouteNote(o: { engine: boolean; shared: boolean; collab: boolean; offer: boolean; state: string | null }): string {
  const on = (b: boolean) => (b ? "on" : "off");
  const path = o.engine ? "offer engine" : "Hermes (passes to host, no offer)";
  return `${path} · WhatsApp engine for Instagram ${on(o.shared)} · collab deals ${on(o.collab)} · hosting offer ${on(o.offer)} · engine state ${o.state ?? "new"}`;
}

export function igSharedPrompt(options: { igsid: string; canHold: boolean; canOffer: boolean }): string {
  return [
    IG_SHARED_PROMPT,
    `[Instagram guest id: ${options.igsid}]`,
    `[Instagram permissions: directOffers=${options.canOffer ? "on" : "off"}, bookingHold=${options.canHold ? "on" : "off"}]`,
  ].join("\n\n");
}

export type IgChatRow = { direction: string; msgType: string; bodyText: string | null; media: IgMediaAttachment[] | null; createdAt: Date; sentBy?: string | null };
export type ChatMessage = { role: "user" | "assistant"; content: string };

function chatContentOf(row: IgChatRow): string | null {
  if (row.msgType === "deleted" || row.msgType === "unsupported") return null;
  const raw = row.bodyText?.trim() ?? "";
  if (row.msgType === "text") return raw || null;
  if (row.msgType === "story_reply") return raw ? `[Story reply] ${raw}` : "[Guest replied to a story]";
  if (row.msgType === "attachment") {
    if (/ig_reel|\breel\b/i.test(raw)) return `[Guest sent an Instagram Reel: ${raw}]${row.media?.length ? `\nMedia URLs: ${row.media.map(m => m.url).filter(Boolean).join(", ")}` : ""}`;
    if (/^image\b/i.test(raw)) return `[Guest sent an image attachment${raw.length > 5 ? `: ${raw}` : " (could be Insights screenshots if discussing collaboration)"}]${row.media?.length ? `\nMedia URLs: ${row.media.map(m => m.url).filter(Boolean).join(", ")}` : ""}`;
    return `[Guest sent an attachment${raw ? `: ${raw}` : ""}]${row.media?.length ? `\nMedia URLs: ${row.media.map(m => m.url).filter(Boolean).join(", ")}` : ""}`;
  }
  return raw || null;
}

/**
 * The history sent to the model, oldest first, merged so roles alternate. Accepts text,
 * story replies and attachments (e.g. Reels/images) from the guest; null when already answered.
 */
/** Told to the next model with the guest's open message (like WhatsApp's case file), never shown to the guest. */
export const HOLDING_NOTE =
  "[Context, not the guest's words: our automated line \"Sorry, I couldn't reply just now…\" already went to the guest after the message above. Answer what they asked now, and don't repeat that line or apologise again.]";

const isHoldingLine = (r: IgChatRow): boolean => r.direction !== "in" && (r.bodyText ?? "").trim() === HERMES_ERROR_HANDOFF_TEXT;

export function buildChat(rowsOldestFirstAll: IgChatRow[], historyMax: number = HISTORY_MAX): ChatMessage[] | null {
  // An unsent message is gone for the guest too, so it is neither history nor an answer.
  const kept = rowsOldestFirstAll.filter((r) => r.msgType !== "deleted");
  // The fixed "couldn't reply" line (error hand-off or the reply watchdog's holding line) is not an answer: the guest's
  // message before it is still open, and the model is told the line went out instead of seeing it as its own reply.
  let held = false;
  while (kept.length && isHoldingLine(kept[kept.length - 1]!)) {
    kept.pop();
    held = true;
  }
  const rowsOldestFirst = kept.filter((r) => !isHoldingLine(r));
  const last = rowsOldestFirst[rowsOldestFirst.length - 1];
  if (!last || last.direction !== "in" || !chatContentOf(last)) return null;
  const chat: ChatMessage[] = [];
  for (const r of rowsOldestFirst.slice(-historyMax)) {
    const text = chatContentOf(r);
    if (!text) continue;
    const role = r.direction === "in" ? "user" : "assistant";
    const prev = chat[chat.length - 1];
    if (prev && prev.role === role) prev.content += `\n${text}`;
    else chat.push({ role, content: text });
  }
  while (chat[0]?.role === "assistant") chat.shift();
  if (held && chat.length) chat[chat.length - 1]!.content += `\n\n${HOLDING_NOTE}`;
  return chat.length ? chat : null;
}

/** Intro once per conversation; again only when the chat was silent for 24 h before this message. */
export function needsIntro(introSentAt: Date | null, previousMessageAt: Date | null, now: Date = new Date()): boolean {
  if (!introSentAt) return true;
  return previousMessageAt !== null && now.getTime() - previousMessageAt.getTime() >= DAY_MS;
}

const REEL_MARKER = /ig_reel|\breel\b/i;

/** When the sender is an allowed owner Instagram id and their latest inbound message is a Reel,
 * return the Reel caption (if any) so it can be proposed as an owner_strategy knowledge candidate.
 * Pure: no DB, network, or logger. Dormant unless INSTAGRAM_OWNER_IGSIDS is configured. */
export function ownerReelInsight(igsid: string, ownerIds: readonly string[], rowsOldestFirst: IgChatRow[]): string | null {
  if (!ownerIds.includes(igsid)) return null;
  const last = rowsOldestFirst[rowsOldestFirst.length - 1];
  if (!last || last.direction !== "in" || last.msgType !== "attachment") return null;
  const raw = last.bodyText?.trim() ?? "";
  if (!REEL_MARKER.test(raw)) return null;
  return raw.replace(REEL_MARKER, "").trim() || null;
}

const IG_NOTICE_START = /^(?:⚠|⛔|♻|◐|⏳|⚡|⏩|📬|❌|✕|🚫|🔒|🔄)/u;
const IG_ERROR_TEXT = /check gateway logs|traceback \(most recent|\bexception\b|error code:|\bHTTP [45]\d\d\b|provider (failed|error|authentication)|rate limit|context (length|window)|invalid_request_error|^api call failed after|^billing or credits exhausted/i;
const IG_MODEL_NAME = /\b(claude|anthropic|nemotron|nvidia|openai|chatgpt|gpt-?\d|gemini|llama)\b/i;
const IG_NO_MODEL_REPLY = "Our Marketing Team uses an assistant to reply quickly, and our host reviews everything. I can't go into the technology behind it, but I'd love to help with staying with us or your dates!";

const SAFE_IG_ACTION_URL = /https:\/\/rajkuthirhomestays\.casa\/(?:rates(?:\?[A-Za-z0-9_=&%+-]+)?#rates-book-online|pay#[A-Za-z0-9_-]+)/gi;

/** Our own info links that Hermes's rules (SOUL.md) tell it to send: kept in the text, never a CTA button. */
const OWN_INFO_URL = /https:\/\/(?:rajkuthirhomestays\.casa\/(?:house-rules|cafe-soi-shantiniketan|gallery|rates)|maps\.app\.goo\.gl\/aEdaJaaeEy1DZ8Ps8)(?![\w\/?#%&=-])/gi;

/** Extracts the primary verified booking/payment link from a reply, for native IG CTA buttons. */
export function extractIgActionLink(text: string): { kind: "pay" | "book"; url: string } | null {
  const matches = text.match(SAFE_IG_ACTION_URL);
  if (!matches?.length) return null;
  const pay = matches.find((u) => /\/pay#/i.test(u));
  if (pay) return { kind: "pay", url: pay };
  return { kind: "book", url: matches[0]! };
}

function preserveSafeActionUrls(text: string): string {
  const kept: string[] = [];
  // The booking desk's wa.me link (accepted creators, collab-handoff-rules) is kept too, never as a CTA button.
  const keep = new RegExp(`${SAFE_IG_ACTION_URL.source}|${DESK_LINK_RE.source}|${OWN_INFO_URL.source}`, "gi");
  const masked = text.replace(keep, (m) => {
    const idx = kept.push(m) - 1;
    return `RKACTIONURLTOKEN${idx}X`;
  });
  let cleaned = stripUrls(masked).replace(/\*\*|__|`/g, "").trim();
  kept.forEach((url, idx) => {
    cleaned = cleaned.replace(`RKACTIONURLTOKEN${idx}X`, url);
  });
  return cleaned;
}

export function sanitizeIgModelReply(modelText: string): { ok: true; text: string } | { ok: false; reason: "empty" | "escalate" | "error" } {
  const trimmed = modelText.replace(/\[Instagram guest id:[^\]]*\]/gi, "").trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  if (trimmed.toUpperCase() === "ESCALATE") return { ok: false, reason: "escalate" };
  if (IG_NOTICE_START.test(trimmed) || IG_ERROR_TEXT.test(trimmed)) return { ok: false, reason: "error" };
  if (IG_MODEL_NAME.test(trimmed)) return { ok: true, text: IG_NO_MODEL_REPLY };
  return { ok: true, text: trimmed };
}

/** The DM pieces to send (each within Instagram's byte limit), or [] if the model gave nothing usable. */
export function composeReply(modelText: string, withIntro: boolean, introText: string = INTRO): string[] {
  const safe = sanitizeIgModelReply(modelText);
  if (!safe.ok) return [];
  const body = preserveSafeActionUrls(safe.text);
  if (!body) return [];
  return splitMessage(withIntro ? `${introText}\n\n${body}` : body).slice(0, MAX_PIECES);
}

const IG_HANDOFF_GUEST_RE =
  /\b(owner|host|sourja|human|call me|complain\w*|refund\w*|cancel\w*|custom deal|wedding|party|corporate|event\w*)\b/i;
/** "Hi Sourja, ..." greets the host; it does not ask for him. */
const GREETS_HOST_RE = /^\s*(?:hi|hello|hey|dear|namaste|namaskar|nomoskar)[\s,]+sourja\b/i;
const IG_HANDOFF_BOT_RE = /\b(our host|sourja|help shortly|review and get back|get back to you|take over)\b/i;

/** True when Hermes could not answer, handed off, or the DM asks for a collab, refund, complaint or the host. */
export function igNeedsOwnerHandoff(guestTexts: string[], botReply: string | null): boolean {
  if (botReply === null) return true;
  if (looksLikeCollab(guestTexts) || guestTexts.some((t) => IG_HANDOFF_GUEST_RE.test(t.replace(GREETS_HOST_RE, "")))) return true;
  return IG_HANDOFF_BOT_RE.test(botReply);
}

/** How long a guest's pause must be before Hermes answers, so a burst of messages gets one reply. */
export const SETTLE_MS = 8_000;

/** Milliseconds to wait before answering: none once the newest inbound message is SETTLE_MS old. */
export function settleWaitMs(lastInboundAt: Date | null, nowMs: number, settleMs = SETTLE_MS): number {
  if (!lastInboundAt) return 0;
  return Math.max(0, Math.min(settleMs, lastInboundAt.getTime() + settleMs - nowMs));
}
