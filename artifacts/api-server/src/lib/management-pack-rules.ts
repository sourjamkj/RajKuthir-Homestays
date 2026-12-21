import { addDays, istMoment } from "./review-rules.ts";

/**
 * The guests' ID pack for Sobuj Potro management, so the guests are let in at
 * the gate. Pure rules; management-pack.ts sends it.
 *
 *  - goes 24 hours before check-in (12 noon the day before), once the IDs are
 *    verified; verified later, it goes as soon as they are. With BOOKING_FLOW_V2
 *    (owner's step 4, 15 Dec 2026) it goes as soon as every ID is verified
 *  - never after check-out time, never for a cancelled booking
 *  - carries only guest name and stay dates; no head count, booking reference, or money
 */

export type PackBooking = {
  status: string;
  checkIn: string;
  checkOut: string;
  guestName: string | null;
  guestPhone?: string | null;
};

export function packDocumentsReady(statuses: readonly string[]): boolean {
  return statuses.length > 0 && statuses.every((status) => status === "verified");
}

export function packDue(b: PackBooking, verified: boolean, now: Date, onVerify = false): boolean {
  if (b.status !== "confirmed" || !verified) return false;
  return (onVerify || now >= istMoment(addDays(b.checkIn, -1), 12)) && now < istMoment(b.checkOut, 11);
}

const day = (iso: string) =>
  new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`));

/** Match the management WhatsApp template: guest name, check-in, check-out. */
export function packTemplateParams(b: PackBooking): string[] {
  return [b.guestName?.trim() || "Guest", day(b.checkIn), day(b.checkOut)];
}

export function packFilename(b: PackBooking): string {
  return `guest-ids-${b.checkIn}.pdf`;
}
