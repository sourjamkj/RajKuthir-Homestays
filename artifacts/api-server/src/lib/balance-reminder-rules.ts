import { OTA_SOURCES } from "./invoice-rules.ts";
import { addDays, istDateOf, istMoment } from "./review-rules.ts";

/**
 * Reminders for a stay's balance (total minus what was received), pointing the
 * guest to the UPI QR in a freshly built booking confirmation (owner, 20 Dec 2026).
 * OTA guests paid the platform in full, so their gap is commission, never owed.
 */

export const BALANCE_TEMPLATE = "rk_balance_due";

/** Off until BALANCE_REMINDERS=on: no balance message is queued and no balance alert is raised. */
export function balanceRemindersOn(env: Record<string, string | undefined>): boolean {
  return env["BALANCE_REMINDERS"]?.trim().toLowerCase() === "on";
}

/** What the guest still owes, in paise; 0 when nothing is owed or it can't be known. */
export function owedBalancePaise(b: { source: string; status: string; grossPaise: number | null; receivedPaise: number | null }): number {
  if (b.status !== "confirmed" || OTA_SOURCES.includes(b.source) || !b.grossPaise) return 0;
  return Math.max(0, b.grossPaise - Math.max(0, b.receivedPaise ?? 0));
}

const FIRST_HOUR = 10; // the day before check-in, so guests can pay before they travel (owner, 21 Dec 2026)
const CHECKIN_DAY_HOUR = 14; // check-in day, after the 9 am / noon deposit messages
const EVENING_HOUR = 19;
const CHECKOUT_HOUR = 8; // before the 10 am checkout reminder and the 11 am check-out
const LAST_SEND_HOUR = 11;

/** When the first reminder goes: 10 am the day before check-in, or now if that has passed and the guest hasn't left. */
export function firstBalanceReminder(checkIn: string, checkOut: string, now: Date): Date | null {
  const first = istMoment(addDays(checkIn, -1), FIRST_HOUR);
  if (now.getTime() < first.getTime()) return first;
  return now.getTime() < istMoment(checkOut, LAST_SEND_HOUR).getTime() ? now : null;
}

/** The next reminder after one sent at `now`: 2 pm on check-in day, 7 pm each evening of the stay, then 8 am on check-out day; null after that. */
export function nextBalanceReminder(checkIn: string, checkOut: string, now: Date): Date | null {
  const slots: Date[] = [istMoment(checkIn, CHECKIN_DAY_HOUR)];
  for (let day = checkIn; day < checkOut; day = addDays(day, 1)) slots.push(istMoment(day, EVENING_HOUR));
  slots.push(istMoment(checkOut, CHECKOUT_HOUR));
  // At least an hour apart, so a catch-up send at 6:30 pm isn't followed by another at 7.
  return slots.find((slot) => slot.getTime() >= now.getTime() + 60 * 60 * 1000) ?? null;
}

/** Which owner alert is due now for an unpaid balance: 9 pm on check-in day, 9 am on check-out day (until 11 am). */
export function balanceAlertSlot(checkIn: string, checkOut: string, now: Date): "checkin" | "checkout" | null {
  const today = istDateOf(now);
  if (today === checkIn && now.getTime() >= istMoment(checkIn, 21).getTime()) return "checkin";
  if (today === checkOut && now.getTime() >= istMoment(checkOut, 9).getTime() && now.getTime() < istMoment(checkOut, LAST_SEND_HOUR).getTime()) return "checkout";
  return null;
}

/** A stay's live online link that can be shared again: same amount, and valid for at least another day. */
export function reusableBalanceLink<T extends { amount_paise: number; expires_at: Date }>(open: T[], amountPaise: number, now: Date): T | undefined {
  return open.find((row) => row.amount_paise === amountPaise && row.expires_at.getTime() > now.getTime() + 86_400_000);
}
