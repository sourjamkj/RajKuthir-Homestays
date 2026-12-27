import { deliverablesNote } from "./collab-cmo-rules.ts";
import { addDays, istMoment } from "./review-rules.ts";

/**
 * Extra messages for a stay booked with a collab code (owner, 23 Dec 2026): the guest gets the
 * normal confirmation and ID reminders, plus a check-in note with the one dinner on the house
 * (unless it is switched off for the code) and the agreed posts, then reminders for the posts after check-out. Other guests get none of these.
 */

export const COLLAB_WELCOME_TEMPLATE = "rk_collab_welcome";
export const COLLAB_DELIVERABLES_TEMPLATE = "rk_collab_deliverables";
export const COLLAB_CAFE_TEMPLATE = "rk_collab_cafe_dinner";

/** The guest's check-in note. Without the dinner it is the posts note, which takes the same three parameters. */
export const collabWelcomeTemplate = (cafeDinner: boolean): string => (cafeDinner ? COLLAB_WELCOME_TEMPLATE : COLLAB_DELIVERABLES_TEMPLATE);

/** Cafe Soi's WhatsApp: COLLAB_CAFE_PHONE, else the order number on the website's Cafe Soi page. */
export function cafePhone(env: Record<string, string | undefined>): string {
  return env["COLLAB_CAFE_PHONE"]?.trim() || "+91 98308 36670";
}

/** Off until COLLAB_MESSAGES=on, once Meta has approved both templates. */
export function collabMessagesOn(env: Record<string, string | undefined>): boolean {
  return env["COLLAB_MESSAGES"]?.trim().toLowerCase() === "on";
}

/** Posts are due 7 days after check-out (the deliverables every offer lists). */
export const DUE_DAYS = 7;
export const dueDateOf = (checkOut: string): string => addDays(checkOut, DUE_DAYS);

/** What a template parameter can hold: one line, the offer's own note or the standard list. */
export function deliverablesParam(note: string | null | undefined): string {
  const line = (note ?? "").replace(/\s+/g, " ").trim();
  return line || deliverablesNote();
}

/**
 * The check-in note to the guest and the dinner note to the café go only once check-in is completed
 * (owner, 23 Dec 2026): queued for the 12 noon check-in, they wait until the stay's check-in welcome has
 * gone out, which needs the ID verified and the deposit paid (notifications-repo claim gate).
 */
export const collabWelcomeAt = (checkIn: string): Date => istMoment(checkIn, 12);

/** Post reminders: 11 am the day after check-out, on day 5 and on the due day (day 7). */
const REMINDER_DAYS = [1, 5, DUE_DAYS] as const;
const REMINDER_HOUR = 11;
/** The owner is told on day 8 if the posts aren't marked received, instead of a 4th reminder. */
export const OWNER_ALERT_DAY = DUE_DAYS + 1;

export function reminderSlots(checkOut: string): Date[] {
  return REMINDER_DAYS.map((d) => istMoment(addDays(checkOut, d), REMINDER_HOUR));
}

export const firstDeliverablesReminder = (checkOut: string): Date => reminderSlots(checkOut)[0]!;

/** The next step after one done at `now`: the next reminder, then the day-8 owner alert, then nothing. */
export function nextDeliverablesStep(checkOut: string, now: Date): Date | null {
  const slots = [...reminderSlots(checkOut), istMoment(addDays(checkOut, OWNER_ALERT_DAY), REMINDER_HOUR)];
  return slots.find((slot) => slot.getTime() > now.getTime() + 60 * 60 * 1000) ?? null;
}

/** True when the step due now is the owner alert, not a message to the guest. */
export function isOwnerAlertStep(checkOut: string, now: Date): boolean {
  return now.getTime() >= istMoment(addDays(checkOut, OWNER_ALERT_DAY), REMINDER_HOUR).getTime() - 10 * 60_000;
}
