/**
 * When the owner has taken over a guest's WhatsApp chat (state `human`), nothing may stay stuck if he
 * forgets to hand it back (his concern, 14 Dec 2026). Behind the console switch `waTakeoverHold`:
 *  - the guest's scheduled messages wait while he is writing, but only until HOLD_HOURS after his last message;
 *  - the chat returns to Hermes when the guest writes RETURN_HOURS or more after his last message
 *    (the same rule Instagram has, #256).
 * The owner's messages are console replies (Telegram relays included) and console template sends.
 */
export const HOLD_HOURS = 1;
export const RETURN_HOURS = 24;

/** SQL for the owner's last message to the phone held in `phoneSql` (a column or parameter). Null when he never wrote. */
export function lastOwnerMessageSql(phoneSql: string): string {
  return `(SELECT max(o.created_at) FROM wa_inbound_messages o
     WHERE o.phone = ${phoneSql} AND o.direction = 'outbound' AND o.payload->>'source' IN ('owner_inbox', 'admin_template'))`;
}
