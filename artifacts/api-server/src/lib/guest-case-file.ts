import { tierLine } from "./booking-flow-rules";
import { pool } from "@workspace/db";
import { formatCaseFile, formatChatLines, sinceAssistant, type CaseLine } from "./guest-case-file-rules";
import { formatRequests, guestKeyFromPhone } from "./guest-requests-rules";
import { guestKeyForIg, listGuestRequests } from "./guest-requests";
import { bookingLine } from "./handoff-repo";
import { listIgMessages } from "./ig-repo";
import { hermesGuestThreadsOn } from "./owner-settings-state";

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
    .map((r) => ({
      // A template we sent (ID reminder, deposit link...) is not the assistant's reply: it stays in "since your last
      // reply", so a guest's tap on its button ("ID HELP") reaches Hermes with the message it answers.
      who: r.direction === "inbound" ? "guest" : r.source === "owner_inbox" || r.source === "admin_template" || r.source === "owner_app" ? "host" : r.source === "send_template" ? "template" : "assistant",
      text: r.body_text!,
    }));
}

/** The guest's request threads, when that switch is on; one list whichever channel they write on. */
async function requestsSection(guestKey: string | null): Promise<string | null> {
  if (!guestKey || !hermesGuestThreadsOn()) return null;
  return formatRequests(await listGuestRequests(guestKey, true).catch(() => []));
}

export async function waCaseFile(phone: string): Promise<string> {
  const [lines, stay, requests] = await Promise.all([
    waCaseLines(phone),
    bookingLine(phone).catch(() => ({ line: null })),
    requestsSection(guestKeyFromPhone(phone)),
  ]);
  // Counts come from the whole recent chat; only the part Hermes hasn't seen is sent (token cost, Sourja 15 Dec 2026).
  const file = formatCaseFile({ stay: stay.line, lines, includeChat: false });
  const gap = sinceAssistant(lines);
  const gapText = gap.length ? formatChatLines(gap, "Since your last reply, oldest first (our host's replies included):") : "";
  return [file, gapText, requests].filter(Boolean).join("\n");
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
