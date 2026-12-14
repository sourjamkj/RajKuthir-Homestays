import { pool } from "@workspace/db";
import { formatCaseFile, type CaseLine } from "./guest-case-file-rules";
import { bookingLine } from "./handoff-repo";
import { listIgMessages } from "./ig-repo";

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
      who: r.direction === "inbound" ? "guest" : r.source === "owner_inbox" || r.source === "admin_template" ? "host" : "assistant",
      text: r.body_text!,
    }));
}

export async function waCaseFile(phone: string): Promise<string> {
  const [lines, stay] = await Promise.all([waCaseLines(phone), bookingLine(phone).catch(() => ({ line: null }))]);
  return formatCaseFile({ stay: stay.line, lines, includeChat: true });
}

/** Instagram already sends the whole chat to the model, so its case file carries the facts only. */
export async function igCaseFile(igsid: string): Promise<string> {
  const rows = await listIgMessages(igsid, 30);
  const lines: CaseLine[] = rows
    .filter((r) => r.msgType !== "deleted" && r.bodyText?.trim())
    .map((r) => ({
      who: r.direction === "in" ? "guest" : r.sentBy === "hermes" || r.sentBy === "unknown" ? "assistant" : "host",
      text: r.bodyText!,
    }));
  return formatCaseFile({ stay: "Instagram guest (no booking is linked to an Instagram account)", lines, includeChat: false });
}
