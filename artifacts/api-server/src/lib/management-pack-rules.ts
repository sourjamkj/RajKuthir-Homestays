import { addDays, istMoment } from "./review-rules.ts";

/**
 * The guests' ID pack for Sobuj Potro management, so the guests are let in at
 * the gate. Pure rules; management-pack.ts sends it.
 *
 *  - goes 24 hours before check-in (12 noon the day before), once the IDs are
 *    verified; verified later, it goes as soon as they are
 *  - never after check-out time, never for a cancelled booking
 *  - carries no money: guest name, dates, head count and booking reference only
 */

export type PackBooking = {
  status: string;
  checkIn: string;
  checkOut: string;
  guestName: string | null;
  guestPhone?: string | null;
  guests: number | null;
  reference: string | null;
};

export function packDue(b: PackBooking, verified: boolean, now: Date): boolean {
  if (b.status !== "confirmed" || !verified) return false;
  return now >= istMoment(addDays(b.checkIn, -1), 12) && now < istMoment(b.checkOut, 11);
}

const day = (iso: string) =>
  new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`));

/** {{1}} guest, {{2}} check-in, {{3}} check-out, {{4}} guests, {{5}} booking reference. */
export function packTemplateParams(b: PackBooking): string[] {
  return [b.guestName?.trim() || "Guest", day(b.checkIn), day(b.checkOut), String(b.guests ?? "—"), b.reference ?? "—"];
}

export function packFilename(b: PackBooking): string {
  return `guest-ids-${b.reference ?? b.checkIn}.pdf`.replace(/[^\w.-]/g, "-");
}
