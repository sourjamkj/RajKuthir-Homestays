/**
 * The owner's 10-step booking flow (15 Dec 2026): payment → confirmation + house rules →
 * ID upload and reminders → IDs to management once verified → arrival reminder →
 * deposit at check-in → welcome only after the deposit → check-out, refund, review.
 * Off until BOOKING_FLOW_V2=on, so each change ships switched off. Pure.
 */
export function bookingFlowV2On(env: Record<string, string | undefined> = process.env): boolean {
  return env["BOOKING_FLOW_V2"]?.trim().toLowerCase() === "on";
}
