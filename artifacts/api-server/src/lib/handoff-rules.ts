import { randomBytes } from "node:crypto";

const CODE_RE = /Ref #([A-HJ-NP-Z2-9]{6})/g;

export function newTicketCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
  return Array.from(randomBytes(6), (b) => alphabet[b % alphabet.length]).join("");
}

/** Guest words shown to the owner: no forged "Ref #" marker, no long digit runs (IDs, cards), one line, capped. */
export function safeGuestText(text: string | null | undefined, max = 1000): string {
  return (text ?? "").replace(/Ref\s*#/gi, "").replace(/\d[\d\s-]{7,}\d/g, "…").replace(/\s+/g, " ").trim().slice(0, max);
}

/** The ticket code of the alert the owner replied to: the last marker in its text, or null. */
export function codeFromAlertText(text: string | null | undefined): string | null {
  const all = [...(text ?? "").matchAll(CODE_RE)];
  return all.length ? all[all.length - 1]![1]! : null;
}

// Words a creator uses about their own work. Plain guest words ("any promotion?", "can we shoot reels?",
// an email address like name@gmail.com) are left out on purpose, so a guest never lands in the creator flow.
const COLLAB_RE = /\b(collab(orat(e|ing|ion|ions))?s?|barter|influencer\w*|content creator|creator|paid partnership|brand deal|sponsor(ed|ship)?|media kit|promote (you|your)|(my|our) (reels?|followers|audience|page)|reels? (collab|for (you|your))|\d+(\.\d+)?\s*k?\s*followers|paid promotions?|promotion for (you|your))\b|কোলাব|কোলাবরেশন|कोलैब|कोलाब|(?<![\w.])@[a-z0-9._]{3,30}(?![a-z0-9._]*\.(com|in|net|org|co)\b)|instagram\.com\//i;

/** Creator or influencer outreach, as opposed to a guest question. Words only: it picks the alert's wording, nothing is committed. */
export function looksLikeCollab(texts: string[]): boolean {
  return texts.some((t) => COLLAB_RE.test(t));
}

/** Profiles the sender wrote themselves (handles, instagram.com links), as typed, max 3. */
export function profilesIn(texts: string[]): string[] {
  const found = texts.join(" ").match(/@[A-Za-z0-9._]{3,30}|instagram\.com\/[A-Za-z0-9._]{2,30}/gi) ?? [];
  return [...new Set(found.map((f) => f.toLowerCase()))].slice(0, 3);
}

export function handoffTelegramBody(input: {
  phone?: string;
  channel?: "whatsapp" | "instagram";
  guestLabel?: string;
  firstName: string | null;
  stay: string | null;
  questions: string[];
  code: string;
  /** Set for creator outreach: profiles they wrote and how many images/files they sent (Insights screenshots). */
  collab?: { profiles: string[]; attachments: number };
}): string {
  const channel = input.channel ?? "whatsapp";
  const channelName = channel === "instagram" ? "Instagram" : "WhatsApp";
  const header = input.guestLabel ?? `Guest: +${input.phone ?? ""}${input.firstName ? ` (${input.firstName})` : ""}`;
  // Telegram cuts a message at 4000 characters: keep the Ref marker inside it.
  const per = Math.min(1000, Math.floor(3000 / Math.max(1, input.questions.length)));
  const said = input.questions.map((q) => safeGuestText(q, per)).filter(Boolean);
  return [
    header,
    input.collab ? "Type: creator / collab message (not a guest booking)" : null,
    input.stay && !(input.collab && input.stay.startsWith("No booking")) ? `Booking: ${input.stay}` : null,
    input.collab?.profiles.length ? `Profile they gave: ${input.collab.profiles.join(", ")}` : null,
    input.collab ? `Insights: ${input.collab.attachments ? `${input.collab.attachments} image/file(s) sent, open the inbox to view them` : "none sent yet"}` : null,
    said.length ? `Their question, exactly:\n${said.map((q) => `“${q}”`).join("\n")}` : "No message text (media or button).",
    input.collab
      ? `Hermes offered nothing (no dates, stay or cash). Reply to this message with exactly what to send; it goes to them on ${channelName} as you typed it.`
      : `Reply to this message to answer them on ${channelName}.`,
    `Ref #${input.code}`,
  ].filter((line) => line !== null).join("\n");
}

/** The one line Telegram shows after the owner replies to a guest alert: a green tick when it went, red when it didn't. */
export function relayAnswer(ok: boolean, message: string): string {
  return `${ok ? "✅" : "🔴"} ${message}`;
}

/** Red alert when Meta reports that an owner's reply (console or Telegram) did not reach the guest after all. */
export function ownerReplyFailedAlert(input: { phone: string; error: string | null; waId: string }) {
  return {
    title: "🔴 Your WhatsApp reply was not delivered",
    body: `Your reply to +${input.phone} failed after sending${input.error ? `: ${input.error}` : ""}. Open the chat to resend it, or call the guest.`,
    dedupeKey: `owner-reply-failed:${input.waId}`,
  };
}
