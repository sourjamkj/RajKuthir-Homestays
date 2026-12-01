import { addDays, istDateOf, istMoment } from "./review-rules.ts";

/**
 * When a repeating guest message goes out again, or null when it is done.
 * Verification: the first reminder is sent with booking confirmation. The
 * final cycle starts 48 hours before check-in and repeats every 18 hours
 * while there is still time before arrival. Verification cancels the row.
 * Review request: one reminder at 6 pm the day after check-out.
 */
export function nextRepeat(kind: "verification_reminder" | "review_request", checkIn: string, checkOut: string, now: Date): Date | null {
  if (kind === "verification_reminder") {
    const finalCycleStart = istMoment(addDays(checkIn, -2), 0);
    if (now.getTime() < finalCycleStart.getTime()) return finalCycleStart;

    const next = new Date(now.getTime() + 18 * 60 * 60 * 1000);
    const checkInAt = istMoment(checkIn, 0);
    return next.getTime() < checkInAt.getTime() ? next : null;
  }
  const reminder = istMoment(addDays(checkOut, 1), 18);
  return now.getTime() < reminder.getTime() - 12 * 60 * 60 * 1000 ? reminder : null;
}
