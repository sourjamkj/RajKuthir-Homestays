import { REVIEW_MAX_DAYS, addDays, istDateOf, istMoment } from "./review-rules.ts";

/**
 * When a repeating guest message goes out again, or null when it is done.
 * Verification: the first ID request goes at payment. Repeats start 48 hours before the 12 noon
 * check-in and go 3 a day at ID_REMINDER_HOURS (10 am, 3 pm, 8 pm IST), then a last one at
 * 10 am on check-in day (owner's rules, 21 and 31 Dec 2026). A fully verified party cancels the row.
 * Review request: REVIEW_REMINDERS reminders, each at 6 pm IST two days after the previous send (owner's rule,
 * 22 Dec 2026: every guest, with reminders), never beyond 10 days after check-out. `sendsSoFar` counts this send.
 */
export const REVIEW_REMINDERS = 2;

export function nextRepeat(kind: "verification_reminder" | "review_request" | "checkin_deposit", checkIn: string, checkOut: string, now: Date, sendsSoFar = 1): Date | null {
  if (kind === "checkin_deposit") {
    // The deposit ask repeats every 3 hours on check-in day until it is paid (a paid deposit cancels the row);
    // the approved template says "today", so it never runs into the next day (owner's rule, 14 Dec 2026).
    const next = new Date(now.getTime() + 3 * 60 * 60 * 1000);
    return next.getTime() <= istMoment(checkIn, 21).getTime() ? next : null;
  }
  if (kind === "verification_reminder") return idReminderSlot(checkIn, new Date(now.getTime() + 60_000));
  if (sendsSoFar > REVIEW_REMINDERS) return null;
  const reminder = istMoment(addDays(istDateOf(now), 2), 18);
  return reminder.getTime() <= istMoment(addDays(checkOut, REVIEW_MAX_DAYS), 21).getTime() ? reminder : null;
}

/** ID reminder repeats: 10 am, 3 pm and 8 pm IST (owner's rule, 21 Dec 2026: "from 48 hours at 3 a day"). */
export const ID_REMINDER_HOURS = [10, 15, 20] as const;

/**
 * The first ID reminder slot at or after `from`: within the 48 hours before the 12 noon
 * check-in (owner's step 3), ending with 10 am on check-in day. Null once none is left.
 */
export function idReminderSlot(checkIn: string, from: Date): Date | null {
  const windowStart = istMoment(checkIn, 12).getTime() - 48 * 60 * 60 * 1000;
  const checkInDay = istMoment(checkIn, 10);
  for (const day of [addDays(checkIn, -2), addDays(checkIn, -1)]) {
    for (const hour of ID_REMINDER_HOURS) {
      const slot = istMoment(day, hour).getTime();
      if (slot >= windowStart && slot >= from.getTime()) return new Date(slot);
    }
  }
  return checkInDay.getTime() >= from.getTime() ? checkInDay : null;
}
