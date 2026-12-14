import { REVIEW_MAX_DAYS, addDays, istDateOf, istMoment } from "./review-rules.ts";

/**
 * When a repeating guest message goes out again, or null when it is done.
 * Verification: the first reminder is sent with booking confirmation, then
 * every 18 hours while there is still time before arrival. Verification
 * cancels the row.
 * Review request: at most ONE reminder, 6 pm IST two days after the first ask (not rebased on check-out, because the ask now waits for the deposit refund); never after a reminder, never beyond 10 days after check-out.
 */
export function nextRepeat(kind: "verification_reminder" | "review_request" | "checkin_deposit", checkIn: string, checkOut: string, now: Date, reminderAlreadySent = false): Date | null {
  if (kind === "checkin_deposit") {
    // The deposit ask repeats every 3 hours on check-in day until it is paid (a paid deposit cancels the row);
    // the approved template says "today", so it never runs into the next day (owner's rule, 14 Dec 2026).
    const next = new Date(now.getTime() + 3 * 60 * 60 * 1000);
    return next.getTime() <= istMoment(checkIn, 21).getTime() ? next : null;
  }
  if (kind === "verification_reminder") {
    const next = new Date(now.getTime() + 18 * 60 * 60 * 1000);
    const checkInAt = istMoment(checkIn, 0);
    return next.getTime() < checkInAt.getTime() ? next : null;
  }
  if (reminderAlreadySent) return null;
  const reminder = istMoment(addDays(istDateOf(now), 2), 18);
  return reminder.getTime() <= istMoment(addDays(checkOut, REVIEW_MAX_DAYS), 21).getTime() ? reminder : null;
}
