/**
 * A reply Agent Ryan drafts for a guest, held on the site until the owner says send (Sourja, 24 Dec 2026:
 * Ryan offered "reply send" for @mechfoodie and then had no way to send it). Pure: no database or network.
 *
 * The site, not Ryan's AI, posts the draft to Telegram with its buttons, so what the owner sees is
 * exactly what goes; a tap, a reply of "send" to that message, or a plain "send" soon after it sends that text
 * (Ryan's guest_send.py reads the words; the site only takes the draft code and the action).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** A plain "send" (not a reply to a message) is taken to mean the last draft only within this time. */
export const LATEST_DRAFT_MINUTES = 30;

/** "@MechFoodie", "mechfoodie" or an instagram.com link -> "mechfoodie"; null when it can't be a handle. */
export function normaliseHandle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const h = raw.trim().replace(/^https?:\/\/(www\.)?instagram\.com\//i, "").replace(/[/?#].*$/, "").replace(/^@/, "").toLowerCase();
  return /^[a-z0-9._]{1,30}$/.test(h) ? h : null;
}

export type DraftAction = "send" | "hermes" | "cancel";

/** When a reply can no longer be sent: 24 hours after the guest's last message (Instagram and WhatsApp alike). */
export function windowClosesAt(lastInboundAt: Date | null): Date | null {
  return lastInboundAt ? new Date(lastInboundAt.getTime() + DAY_MS) : null;
}

export function istTime(at: Date): string {
  return new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(at);
}

/** Telegram buttons on the draft card (callback data `gd:<action>:<code>`, run by Ryan's guest_send.py). */
export function draftButtons(code: string): Array<Array<[string, string]>> {
  return [[["Send", `gd:s:${code}`], ["Hermes takes over", `gd:h:${code}`]], [["Cancel", `gd:c:${code}`]]];
}

export function draftCard(input: { code: string; who: string; channelName: string; text: string; closesAt: Date }) {
  return {
    title: `Reply to ${input.who} ready to send`,
    body: [
      input.text,
      "",
      `Draft #${input.code} · ${input.channelName} · nothing sent yet. You can send it until ${istTime(input.closesAt)}.`,
      "Tap Send to post exactly this, or Hermes takes over to let Hermes answer them instead.",
    ].join("\n"),
    buttons: draftButtons(input.code),
  };
}

/** The line for a draft that can't be offered for sending, because only the owner can still write to them. */
export function windowClosedLine(who: string, channelName: string, lastInboundAt: Date | null): string {
  return lastInboundAt
    ? `Not drafted for sending: ${who} last wrote on ${istTime(lastInboundAt)}, so the ${channelName} reply window closed at ${istTime(windowClosesAt(lastInboundAt)!)}. Only you can write to them now, from the ${channelName} app.`
    : `Not drafted for sending: ${who} has never written to us on ${channelName}, so the site can't message them. Only you can, from the ${channelName} app.`;
}
