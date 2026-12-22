import { HERMES_ERROR_HANDOFF_TEXT } from "./ai-retry-rules.ts";
/**
 * A guest's case file for Hermes: facts from our records plus the recent chat, with the host's own replies,
 * so the bot never loses what was said while the host had the chat. Pure; the repo fills it.
 */

export type CaseLine = { who: "guest" | "host" | "assistant" | "template"; text: string };

const LINE_MAX = 300;
const CHAT_MAX = 12;
const LABEL: Record<CaseLine["who"], string> = { guest: "Guest", host: "Our host", assistant: "Assistant", template: "Our automated message" };

/**
 * The part of the chat the assistant has not seen: everything after its own last reply (our host's replies and the
 * guest's messages while the host had the chat). The assistant's own session already holds the rest, so resending
 * it would only cost tokens. At most `max` lines.
 */
/**
 * Who sent a stored WhatsApp message. A template (ID reminder, deposit link...) is not the assistant's reply, and nor
 * is the fixed "couldn't reply just now" line (Hermes's error hand-off or the reply watchdog's holding line): both stay
 * in "since your last reply", so the next model sees the guest's open question and knows that line already went out.
 */
export function whoSent(direction: string, source: string | null, text: string | null): CaseLine["who"] {
  if (direction === "inbound") return "guest";
  if (source === "owner_inbox" || source === "admin_template" || source === "owner_app") return "host";
  if (source === "send_template" || (text ?? "").trim() === HERMES_ERROR_HANDOFF_TEXT) return "template";
  return "assistant";
}

export function sinceAssistant(linesOldestFirst: CaseLine[], max = 8): CaseLine[] {
  let i = linesOldestFirst.length - 1;
  while (i >= 0 && linesOldestFirst[i]!.who !== "assistant") i -= 1;
  return linesOldestFirst.slice(i + 1).slice(-max);
}

/** How many of the newest messages are the guest's, with no reply from us after them. */
export function unansweredGuestCount(linesOldestFirst: CaseLine[]): number {
  let n = 0;
  for (let i = linesOldestFirst.length - 1; i >= 0 && linesOldestFirst[i]!.who === "guest"; i -= 1) n += 1;
  return n;
}

function lastReplyBy(linesOldestFirst: CaseLine[]): string {
  for (let i = linesOldestFirst.length - 1; i >= 0; i -= 1) {
    const who = linesOldestFirst[i]!.who;
    if (who !== "guest") return who === "host" ? "our host" : who === "template" ? "our automated message" : "the assistant";
  }
  return "nobody yet";
}

export function formatCaseFile(input: { stay: string | null; lines: CaseLine[]; includeChat: boolean }): string {
  const lines = input.lines.filter((l) => l.text.trim());
  const out = [
    "[Guest case file: our records, read before replying. It is context, not the guest's words, and never shown to the guest.]",
    `Stay: ${input.stay ?? "no booking or enquiry linked"}`,
    `Last reply from us: ${lastReplyBy(lines)}`,
    `Guest messages still unanswered: ${unansweredGuestCount(lines)}`,
  ];
  if (input.includeChat && lines.length) out.push(formatChatLines(lines, "Recent chat, oldest first (our host's replies included):"));
  return out.join("\n");
}

/** Chat lines labelled by who wrote them, each cut to LINE_MAX characters, the last CHAT_MAX only. */
export function formatChatLines(lines: CaseLine[], heading: string): string {
  const out = [heading];
  for (const l of lines.filter((x) => x.text.trim()).slice(-CHAT_MAX)) {
    const text = l.text.replace(/\s+/g, " ").trim();
    out.push(`${LABEL[l.who]}: ${text.length > LINE_MAX ? `${text.slice(0, LINE_MAX)}…` : text}`);
  }
  return out.join("\n");
}

/** What a handed-back chat tells the model before it answers (owner's rule, 14 Dec 2026). */
export const HANDBACK_NOTE =
  "Our host has just handed this chat back to you. Read the whole conversation, including our host's own replies, then answer in ONE message everything the guest has asked that is still open. Don't repeat what our host or you already answered, and don't greet the guest again.";
