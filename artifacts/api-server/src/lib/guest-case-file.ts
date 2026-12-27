import { tierLine } from "./booking-flow-rules";
import { pool } from "@workspace/db";
import { formatCaseFile, formatChatLines, sinceAssistant, whoSent, type CaseLine } from "./guest-case-file-rules";
import { formatRequests, guestKeyFromPhone } from "./guest-requests-rules";
import { guestKeyForIg, listGuestRequests } from "./guest-requests";
import { bookingLine } from "./handoff-repo";
import { listIgMessages } from "./ig-repo";
import { hermesGuestThreadsOn } from "./owner-settings-state";
import { handoffIgsidFor } from "./collab-handoff";
import { getCollabEntryState } from "./collab-negotiate";
import { latestCollabOfferForSender } from "./collab-repo";

/** The WhatsApp chat, oldest first, with each message marked as the guest's, our host's or the assistant's. */
export async function waCaseLines(phone: string, limit = 12): Promise<CaseLine[]> {
  const { rows } = await pool.query<{ direction: string; body_text: string | null; source: string | null }>(
    `SELECT direction, body_text, payload->>'source' AS source FROM wa_inbound_messages
      WHERE phone = $1 ORDER BY created_at DESC LIMIT $2`,
    [phone, limit],
  );
  return rows
    .reverse()
    .filter((r) => r.body_text?.trim())
    .map((r) => ({ who: whoSent(r.direction, r.source, r.body_text), text: r.body_text! }));
}

/** The guest's request threads, when that switch is on; one list whichever channel they write on. */
async function requestsSection(guestKey: string | null): Promise<string | null> {
  if (!guestKey || !hermesGuestThreadsOn()) return null;
  return formatRequests(await listGuestRequests(guestKey, true).catch(() => []));
}

/** A creator who moved here from Instagram: their deal, so Hermes never asks them for it again. */
async function creatorDealLine(phone: string): Promise<string | null> {
  const igsid = await handoffIgsidFor(phone).catch(() => null);
  if (!igsid) return null;
  const [entry, offer] = await Promise.all([getCollabEntryState(igsid).catch(() => null), latestCollabOfferForSender(igsid).catch(() => null)]);
  const stay = entry?.proposedNights ? `${entry.proposedNights} nights, any number of guests, free with a free-stay code` : "a creator stay";
  const code = offer?.couponCode ? (offer.status === "sent" ? `their code ${offer.couponCode} has been sent` : `their code ${offer.couponCode} is approved`) : "their code waits for the host's approval";
  return `Creator deal: ${entry?.creatorHandle ?? offer?.handle ?? "a creator"} accepted a collab offer on Instagram (${stay}); ${code}. Don't ask for their handle or Insights again. Help them book on the website with the code, and never give the host's own number.`;
}

export async function waCaseFile(phone: string): Promise<string> {
  const [lines, stay, requests, deal] = await Promise.all([
    waCaseLines(phone),
    bookingLine(phone).catch(() => ({ line: null })),
    requestsSection(guestKeyFromPhone(phone)),
    creatorDealLine(phone),
  ]);
  // Counts come from the whole recent chat; only the part Hermes hasn't seen is sent (token cost, Sourja 15 Dec 2026).
  const file = formatCaseFile({ stay: stay.line, lines, includeChat: false });
  const gap = sinceAssistant(lines);
  const gapText = gap.length ? formatChatLines(gap, "Since your last reply, oldest first (our host's replies included):") : "";
  return [deal, file, gapText, requests].filter(Boolean).join("\n");
}

/**
 * Instagram already sends the whole chat to the model, so its case file carries the facts only. Once the guest's
 * Instagram is linked to their mobile number, it shows the same stay and threads as their WhatsApp chat.
 */
export async function igCaseFile(igsid: string): Promise<string> {
  const [rows, key] = await Promise.all([listIgMessages(igsid, 30), guestKeyForIg(igsid).catch(() => null)]);
  const lines: CaseLine[] = rows
    .filter((r) => r.msgType !== "deleted" && r.bodyText?.trim())
    .map((r) => ({
      who: r.direction === "in" ? "guest" : r.sentBy === "hermes" || r.sentBy === "unknown" ? "assistant" : "host",
      text: r.bodyText!,
    }));
  // An Instagram chat with no mobile linked is nobody we host yet (owner's step 9).
  let stay = `Instagram guest (no mobile number linked yet)\n${tierLine("not_guest", null)}`;
  if (key?.startsWith("p:")) {
    const last10 = key.slice(2);
    const { rows: wa } = await pool.query<{ phone: string }>(`SELECT phone FROM wa_conversations WHERE right(phone, 10) = $1 LIMIT 1`, [last10]);
    stay = (await bookingLine(wa[0]?.phone ?? `91${last10}`).catch(() => ({ line: null }))).line ?? stay;
  }
  const requests = await requestsSection(key);
  return [formatCaseFile({ stay, lines, includeChat: false }), requests].filter(Boolean).join("\n");
}
