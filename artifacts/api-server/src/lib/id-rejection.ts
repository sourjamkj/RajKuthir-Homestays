import { bookings, db, pool } from "@workspace/db";
import { eq } from "drizzle-orm";

import { slotsForBooking } from "./guest-id-slots.ts";
import { idRejectedParams, idRejectedTemplateName, idRejectedText, whatGuestGot, type IdUploadVia, type RejectedId } from "./id-rejection-rules.ts";
import { SITE_ORIGIN } from "./seo";
import { ensureWaInboundTables, getOrCreateConversation } from "./wa-webhook";
import { isWithin24h } from "./wa-webhook-rules";
import { sendInteractive, type SendResult, type sendTemplate } from "./whatsapp-client";
import { renderTemplatePreview, verificationTemplateName } from "./whatsapp-templates";

/** payload.kind of the inbox copy of a rejection message; its documentIds are the files the guest was told about. */
export const ID_REJECTED = "id_rejected";

export type Rejection = { rejected: RejectedId[]; documentIds: string[]; missing: number };

/**
 * The IDs this stay must send again, when Claude turned one down that no message has told the guest about;
 * otherwise null. A Reject in the console is left out: the owner sends that message himself.
 */
export async function untoldRejection(bookingId: string): Promise<Rejection | null> {
  await ensureWaInboundTables();
  const { rowCount } = await pool.query(
    `SELECT 1 FROM guest_documents d
      WHERE d.booking_id = $1 AND d.deleted_at IS NULL AND d.status = 'rejected' AND d.verified_by = 'claude'
        AND NOT EXISTS (SELECT 1 FROM wa_inbound_messages w
          WHERE w.direction = 'outbound' AND w.payload->>'kind' = '${ID_REJECTED}' AND w.payload->'documentIds' ? d.id::text)
      LIMIT 1`,
    [bookingId],
  );
  if (!rowCount) return null;
  const rows = await slotsForBooking(bookingId);
  const down = rows.filter((r) => r.status === "rejected");
  if (!down.length) return null;
  const bySlot = new Map(down.map((r) => [r.slot, { slot: r.slot, name: r.guestName, reason: r.rejectionReason ?? "" }]));
  const booking = (await db.select({ guests: bookings.guests }).from(bookings).where(eq(bookings.id, bookingId)).limit(1))[0];
  return {
    rejected: [...bySlot.values()],
    documentIds: down.map((r) => r.documentId),
    missing: Math.max(0, (booking?.guests ?? 0) - new Set(rows.map((r) => r.slot)).size),
  };
}

/** The last rejection message this stay's guest got, and whether it carried the reason. */
export async function lastRejectionNotice(bookingId: string): Promise<{ at: Date; reasonSent: boolean } | null> {
  await ensureWaInboundTables();
  const { rows } = await pool.query<{ created_at: Date; reason_sent: boolean }>(
    `SELECT created_at, coalesce((payload->>'reasonSent')::boolean, false) AS reason_sent FROM wa_inbound_messages
      WHERE direction = 'outbound' AND payload->>'kind' = '${ID_REJECTED}' AND payload->>'bookingId' = $1
      ORDER BY created_at DESC LIMIT 1`,
    [bookingId],
  );
  return rows[0] ? { at: rows[0].created_at, reasonSent: rows[0].reason_sent } : null;
}

/**
 * Sends it: a chat message with an "Upload again" button inside the guest's 24-hour window; outside it
 * rk_id_rejected once approved, and until then the approved ID reminder, whose page shows the reason.
 */
export async function sendRejection(
  send: typeof sendTemplate,
  input: { to: string; params: string[]; token: string; rejection: Rejection },
): Promise<{ outcome: SendResult; copy: { type: "interactive" | "template"; text: string; reasonSent: boolean } }> {
  const [firstName = "there", arrive = ""] = input.params;
  const facts = { firstName, arrive, ...input.rejection };
  if (isWithin24h((await getOrCreateConversation(input.to)).lastInboundAt)) {
    const text = idRejectedText(facts);
    const url = `${SITE_ORIGIN}/pre-arrival#${encodeURIComponent(input.token)}`;
    const outcome = await sendInteractive({ to: input.to, message: { type: "cta_url", body: text, buttonText: "Upload again", url } });
    return { outcome, copy: { type: "interactive", text, reasonSent: true } };
  }
  const own = idRejectedTemplateName();
  const templateName = own ?? verificationTemplateName();
  const params = own ? idRejectedParams(facts) : input.params;
  const outcome = await send({ to: input.to, templateName, languageCode: "en", params, urlButtonParam: input.token });
  return { outcome, copy: { type: "template", text: renderTemplatePreview(templateName, params), reasonSent: own !== null } };
}

/** For the owner's alert, once the send was tried: what the guest really got. */
export async function guestGotLine(bookingId: string, since: Date, via: IdUploadVia, rejected: boolean): Promise<string> {
  const { rows } = await pool.query<{ status: string; sentAt: Date | null; sendAfter: Date; toPhone: string; error: string | null }>(
    `SELECT status::text, sent_at AS "sentAt", send_after AS "sendAfter", to_phone AS "toPhone", error
       FROM whatsapp_messages WHERE booking_id = $1 AND kind = 'verification_reminder'`,
    [bookingId],
  );
  const notice = rejected ? await lastRejectionNotice(bookingId) : null;
  return whatGuestGot({ row: rows[0] ?? null, since, now: new Date(), via, rejected, reasonSent: Boolean(notice?.reasonSent && notice.at >= since) });
}
