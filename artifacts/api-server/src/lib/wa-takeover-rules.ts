/**
 * When the owner has taken over a guest's WhatsApp chat (state `human`), nothing may stay stuck if he
 * forgets to hand it back (his concern, 14 Dec 2026). Behind the console switch `waTakeoverHold`:
 *  - the guest's scheduled messages wait while he is writing, but only until HOLD_HOURS after his last message;
 *  - the chat returns to Hermes when the guest writes RETURN_HOURS or more after his last message
 *    (the same rule Instagram has, #256).
 * Without the switch too, the guest's next message after his reply goes to Hermes at once (21 Dec 2026, storeInbound).
 * The owner's messages are console replies (Telegram relays included) and console template sends.
 */
export const HOLD_HOURS = 1;
export const RETURN_HOURS = 24;

/** SQL for the owner's last message to the phone held in `phoneSql` (a column or parameter). Null when he never wrote. */
export function lastOwnerMessageSql(phoneSql: string): string {
  return `(SELECT max(o.created_at) FROM wa_inbound_messages o
     WHERE o.phone = ${phoneSql} AND o.direction = 'outbound' AND o.payload->>'source' IN ('owner_inbox', 'admin_template', 'owner_app'))`;
}

/**
 * Telegram card for a message held while the owner has the chat. Callback data `wm:<s|h|b>:<uuid>`
 * (40 bytes, limit 64): send it now, hold it one more hour, or hand the chat back to Hermes.
 */
export function heldCard(input: { kind: string; phone: string; releaseAt: Date }) {
  const at = input.releaseAt.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", hour12: true });
  return {
    title: "Scheduled message waiting for you",
    body: `${input.kind.replace(/_/g, " ")} to +${input.phone} is waiting because you are in this chat. It goes by itself at ${at} IST, ${HOLD_HOURS} hour after your last message.`,
  };
}

export function heldButtons(id: string): Array<Array<[label: string, data: string]>> {
  return [[["Send now", `wm:s:${id}`], ["Hold 1 more hour", `wm:h:${id}`]], [["Hand back to Hermes", `wm:b:${id}`]]];
}
