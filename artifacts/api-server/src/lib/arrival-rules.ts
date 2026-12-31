/**
 * Step 6 of the owner's flow (15 Dec 2026): the deposit link goes at check-in time, or at once
 * when the guest arrives (the owner's "Guest arrived" button, or the arrival QR at the villa).
 * Pure: the repo hands over the facts.
 */
export type ArrivalFacts = {
  status: string;
  checkIn: string;
  checkOut: string;
  depositPaid: boolean;
  hasPhone: boolean;
  idsVerified: boolean;
  balancePaid?: boolean;
};

/** Why the deposit link can't go now, in words for the owner, or null when it can. */
export function arrivalProblem(b: ArrivalFacts, todayIst: string): string | null {
  if (b.status !== "confirmed") return "This stay isn't confirmed.";
  if (todayIst < b.checkIn) return `This stay checks in on ${b.checkIn}; the deposit link goes on arrival day.`;
  if (todayIst >= b.checkOut) return "This stay has checked out.";
  if (b.depositPaid) return "The deposit is already paid.";
  if (!b.hasPhone) return "The booking has no WhatsApp number.";
  return null;
}

/** The last four digits a guest types at the arrival QR, checked against the booking's number. */
export function phoneEndsWith(phone: string | null | undefined, last4: unknown): boolean {
  if (typeof last4 !== "string" || !/^\d{4}$/.test(last4.trim())) return false;
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 10 && digits.endsWith(last4.trim());
}

/** A booking reference as a guest types it ("rk-20dec-qpnva "), or null when it can't be one. */
export function cleanReference(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const ref = raw.trim().toUpperCase();
  return /^[A-Z0-9-]{4,40}$/.test(ref) ? ref : null;
}

/**
 * Owner escalations for an unpaid deposit on check-in day: one after each unanswered
 * Pay deposit message (3 pm, 6 pm, 9 pm IST, the ask going at 10 am).
 * Returns the slot's dedupe suffix, or null when no alert is due yet.
 */
export function unpaidAlertSlot(checkIn: string, now: Date): string | null {
  const at = (hour: number) => Date.parse(`${checkIn}T${String(hour).padStart(2, "0")}:00:00+05:30`);
  for (const hour of [21, 18, 15]) if (now.getTime() >= at(hour)) return `:${hour}`;
  return null;
}

/**
 * The stay portal (the booking's deposit page) once the deposit is cleared (owner, 21 Dec 2026): the on-site QR
 * and Hermes send it to a guest staying now. Why it can't go, or null. `lastSentAt` is the welcome's last send,
 * so repeated scans don't send it again and again.
 */
export function portalProblem(b: ArrivalFacts, todayIst: string, lastSentAt: Date | null, now: Date): string | null {
  if (b.status !== "confirmed") return "This stay isn't confirmed.";
  if (todayIst < b.checkIn) return "The stay page opens on check-in day.";
  if (todayIst > b.checkOut) return "This stay has checked out.";
  if (!b.depositPaid) return "The deposit isn't paid yet.";
  if (!b.idsVerified) return "The guests' IDs aren't all verified yet.";
  if (b.balancePaid === false) return "A balance is still to be paid.";
  if (!b.hasPhone) return "The booking has no WhatsApp number.";
  if (lastSentAt && now.getTime() - lastSentAt.getTime() < 10 * 60_000) return "The stay page was sent a few minutes ago.";
  return null;
}
