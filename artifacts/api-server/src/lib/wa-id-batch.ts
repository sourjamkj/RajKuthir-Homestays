import { pool } from "@workspace/db";

import { missingSides } from "./guest-id-rules.ts";
import { slotsForBooking } from "./guest-id-slots.ts";
import { stayIdsVerified } from "./guest-onboarding-repo";
import { lastRejectionNotice, untoldRejection } from "./id-rejection";
import { rejectionSendAt } from "./id-rejection-rules.ts";
import { logger } from "./logger";
import { runNotifications } from "./notifications";
import { rearmIdReminder } from "./notifications-repo";
import { notifyOwner } from "./owner-alerts";
import { autoSendKinds } from "./owner-settings-state";
import { batcher, idBatchText } from "./wa-id-batch-rules.ts";
import { ensureChatIdsTable } from "./wa-id-intake";
import { getOrCreateConversation } from "./wa-webhook";
import { sendText } from "./whatsapp-client";

/** Which of these chat messages were ID files for a stay: the site answers those itself. */
export async function filedIdMessages(waIds: string[]): Promise<Map<string, string>> {
  if (!waIds.length) return new Map();
  await ensureChatIdsTable();
  const { rows } = await pool.query<{ wa_id: string; booking_id: string }>(
    "SELECT wa_id, booking_id FROM wa_chat_ids WHERE wa_id = ANY($1::text[]) AND booking_id IS NOT NULL",
    [waIds],
  );
  return new Map(rows.map((r) => [r.wa_id, r.booking_id]));
}

/** What each guest on the stay still owes, by name: their own booking, in their own chat. */
async function stillNeeded(bookingId: string) {
  const rows = await slotsForBooking(bookingId);
  const slots = [...new Set(rows.map((r) => r.slot))];
  const owed = slots.flatMap((slot) => {
    const mine = rows.filter((r) => r.slot === slot);
    const name = mine[0]!.guestName;
    if (mine.some((r) => r.status === "rejected")) return [`${name}: a new ID photo`];
    return missingSides(mine).map((side) => `${name}: the ${side.toLowerCase()}`);
  });
  const booked = (await pool.query<{ guests: number | null }>("SELECT guests FROM bookings WHERE id = $1", [bookingId])).rows[0]?.guests ?? 0;
  if (booked > slots.length) owed.push(`an ID for ${booked - slots.length} more guest${booked - slots.length === 1 ? "" : "s"}`);
  return { owed, extra: slots.length > booked };
}

export async function replyToIdBatch(phone: string, bookingId: string): Promise<void> {
  try {
    if ((await getOrCreateConversation(phone)).state === "human") return;
    // A turned-down ID: the reason message is the one reply.
    if (await untoldRejection(bookingId)) {
      const now = new Date();
      const due = rejectionSendAt((await lastRejectionNotice(bookingId))?.at ?? null, "chat", now);
      if (due > now) return answerIdBatch(phone, bookingId, due.getTime() - now.getTime());
      await rearmIdReminder(bookingId, autoSendKinds().includes("verification_reminder"), now);
      await runNotifications();
      if (((await lastRejectionNotice(bookingId))?.at.getTime() ?? 0) >= now.getTime()) return;
    }
    const { rowCount: oneSide } = await pool.query(
      "SELECT 1 FROM wa_chat_ids WHERE phone = $1 AND outcome = 'unclear' AND created_at > now() - interval '3 minutes' LIMIT 1",
      [phone],
    );
    const text = idBatchText({ verified: await stayIdsVerified(bookingId), ...(await stillNeeded(bookingId)), oneSide: Boolean(oneSide) });
    const sent = await sendText({ to: phone, text });
    if (!sent.ok) throw new Error("send refused");
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : "unknown", bookingId }, "Reply to ID photos failed");
    await notifyOwner({
      event: "guest_wants_host",
      title: "ID photos not answered",
      body: "A guest sent ID photos in the chat and the reply did not go. Please check the chat.",
      href: "/admin/whatsapp",
      dedupeKey: `id-batch:${bookingId}:${new Date().toISOString().slice(0, 13)}`,
    }).catch(() => undefined);
  }
}

export const answerIdBatch = batcher(replyToIdBatch);
