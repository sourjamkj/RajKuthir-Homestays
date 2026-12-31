/**
 * Caretaker alerts: what to send, to whom, and when. No database, no clock of
 * its own, no network — caretaker-alerts.ts does those and calls this.
 *
 *   new_booking   as soon as a booking appears, at any hour
 *   checkin_eve   10 am IST the day before check-in
 *   checkout_eve  10 am IST the day before check-out
 *   checkout_day  9 am IST on check-out day (flow v2, owner's step 10; automatic sender only)
 *   cancelled     when a booking the caretaker was told about is cancelled
 *
 * Every alert goes to the caretaker and to the owner. Each (booking, kind,
 * recipient) is sent at most once; caretaker-alerts.ts records it.
 */

export type AlertKind = "new_booking" | "checkin_eve" | "checkout_eve" | "checkout_day" | "cancelled";

export type AlertBooking = {
  id: string;
  source: string;
  status: "pending" | "confirmed" | "cancelled";
  guestName: string | null;
  guestPhone: string | null;
  checkIn: string;
  checkOut: string;
  guests: number | null;
  pets: number | null;
  grossPaise: number | null;
  receivedPaise: number | null;
  commissionPaise?: number | null;
  createdAt: Date;
};

export type DueAlert = { bookingId: string; kind: AlertKind; text: string };

const IST_MS = 330 * 60_000;
const HOUR = 3_600_000;
const EVE_HOUR = 10;

/** The UTC instant of hh:00 IST on an ISO date. */
export function istAt(isoDate: string, hour: number): Date {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!, hour) - IST_MS);
}

export function istDate(at: Date): string {
  return new Date(at.getTime() + IST_MS).toISOString().slice(0, 10);
}

function addDays(iso: string, days: number): string {
  const at = new Date(`${iso}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

const SOURCE_LABEL: Record<string, string> = {
  direct: "Direct (website)",
  manual: "Offline",
  bookingCom: "Booking.com",
  airbnb: "Airbnb",
  makeMyTrip: "MakeMyTrip / Goibibo",
};

function day(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(
    new Date(Date.UTC(y!, m! - 1, d!)),
  );
}

function rupees(paise: number): string {
  return new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(Math.round(paise / 100));
}

function nights(b: AlertBooking): number {
  return Math.max(1, Math.round((Date.parse(b.checkOut) - Date.parse(b.checkIn)) / 86_400_000));
}

/** What is still to collect at the property, when the total is known. */
export function balancePaise(b: AlertBooking): number | null {
  if (b.grossPaise === null) return null;
  return Math.max(0, b.grossPaise - (b.receivedPaise ?? 0));
}

/** Channels where the guest pays the OTA, so nothing is collected on site. */
const PREPAID = new Set(["airbnb", "makeMyTrip"]);

/**
 * Payment as the caretaker sees it: "Paid" or "Due", never an amount. The
 * owner keeps the figures; the caretaker only needs to know whether to ask.
 */
export function paymentStatus(b: AlertBooking): "Paid" | "Due" {
  if (PREPAID.has(b.source)) return "Paid";
  // Booking.com can be pay-at-property: once its payout is in, the gap is commission (guest-file.ts channelPayment).
  const received = b.receivedPaise ?? 0;
  if (b.source === "bookingCom" && b.grossPaise !== null && received > 0 && received + (b.commissionPaise ?? b.grossPaise - received) >= b.grossPaise) return "Paid";
  const balance = balancePaise(b);
  return balance === 0 ? "Paid" : "Due";
}

function lines(b: AlertBooking, extra: string[] = []): string {
  const pets = b.pets && b.pets > 0 ? `Yes, ${b.pets}` : "No";
  return [
    `• Guest: ${b.guestName ?? "Name not known yet"}${b.guests ? ` (${b.guests} guest${b.guests === 1 ? "" : "s"})` : ""}`,
    `• Pets: ${pets}`,
    `• Check-in: ${day(b.checkIn)}, from 12 noon`,
    `• Check-out: ${day(b.checkOut)}, by 11 am (${nights(b)} night${nights(b) === 1 ? "" : "s"})`,
    `• Booked via: ${SOURCE_LABEL[b.source] ?? b.source}`,
    b.guestPhone ? `• Guest phone: ${b.guestPhone}` : null,
    `• Payment: ${paymentStatus(b)}`,
    ...extra,
  ].filter((line): line is string => Boolean(line)).join("\n");
}

export function alertText(kind: AlertKind, b: AlertBooking): string {
  switch (kind) {
    case "new_booking":
      return `Raj Kuthir – Sobuj Potro: NEW BOOKING\n${lines(b)}`;
    case "checkin_eve":
      return `Raj Kuthir – Sobuj Potro: guest ARRIVES TOMORROW\n${lines(b, [
        "• Please get the villa ready today: cleaning, fresh linen and towels, drinking water, AC and Wi-Fi working.",
      ])}`;
    case "checkout_eve":
      return `Raj Kuthir – Sobuj Potro: guest CHECKS OUT TOMORROW\n${lines(b, [
        "• Check-out by 11 am. Please check the rooms, collect the keys, and report any damage.",
      ])}`;
    case "checkout_day":
      return `Raj Kuthir – Sobuj Potro: guest CHECKS OUT TODAY\n${lines(b, [
        "• Check-out by 11 am. Please check the villa with the guest, collect the keys, and tell us at once if anything is damaged, so the deposit can be refunded.",
      ])}`;
    case "cancelled":
      return `Raj Kuthir – Sobuj Potro: booking CANCELLED\n• Guest: ${b.guestName ?? "Name not known"}\n• Was: ${day(b.checkIn)} to ${day(b.checkOut)} (${SOURCE_LABEL[b.source] ?? b.source})\n• No need to prepare for these dates.`;
  }
}

const HEADLINE: Record<AlertKind, string> = {
  new_booking: "NEW BOOKING",
  checkin_eve: "guest ARRIVES TOMORROW",
  checkout_eve: "guest CHECKS OUT TOMORROW",
  checkout_day: "guest CHECKS OUT TODAY",
  cancelled: "booking CANCELLED",
};

const ACTION: Record<AlertKind, string> = {
  new_booking: "Please note the dates.",
  checkin_eve: "Please get the villa ready today: cleaning, fresh linen and towels, drinking water, AC and Wi-Fi working.",
  checkout_eve: "Check-out by 11 am. Please check the rooms, collect the keys, and report any damage.",
  checkout_day: "Check-out by 11 am. Please check the villa with the guest, collect the keys, and tell us at once if anything is damaged, so the deposit can be refunded.",
  cancelled: "No need to prepare for these dates.",
};

/**
 * The nine values of the rk_caretaker_alert template, in order: headline,
 * guest, pets, check-in, check-out, booked via, guest phone, payment, action.
 * Meta refuses template values with line breaks, so each is one line.
 */
export function caretakerTemplateParams(kind: AlertKind, b: AlertBooking): string[] {
  const n = nights(b);
  return [
    HEADLINE[kind],
    `${b.guestName ?? "Name not known yet"}${b.guests ? ` (${b.guests} guest${b.guests === 1 ? "" : "s"})` : ""}`,
    b.pets && b.pets > 0 ? `Yes, ${b.pets}` : "No",
    day(b.checkIn),
    `${day(b.checkOut)} (${n} night${n === 1 ? "" : "s"})`,
    SOURCE_LABEL[b.source] ?? b.source,
    b.guestPhone ?? "not known yet",
    kind === "cancelled" ? "n/a" : paymentStatus(b),
    ACTION[kind],
  ];
}

/**
 * Which alerts are due right now and have not been sent.
 *
 * `sent` holds "bookingId:kind" for alerts already delivered to everyone.
 * Rules that keep this quiet rather than noisy:
 *  - a "new booking" only for a booking created in the last 24 hours that
 *    has not ended — a bulk import of old bookings must not page anyone
 *  - an eve reminder only between 10 am the day before and the moment
 *    itself (check-in noon / check-out 11 am), so a late run never sends a
 *    reminder for something already happening
 *  - no check-in reminder for a booking made after its 10 am slot: the
 *    new-booking alert just told them
 *  - "cancelled" only if the caretaker was told about the booking
 */
export function dueAlerts(
  bookings: AlertBooking[],
  sent: ReadonlySet<string>,
  now: Date,
  options: { manual?: boolean; checkoutDay?: boolean } = {},
): DueAlert[] {
  // No quiet hours: the caretaker hears about a booking whatever the hour.
  // Manual mode is the owner's own queue in the console: a new booking stays
  // listed for a week, not a day, in case the console is not opened for a while.
  const manual = options.manual === true;
  const newWindow = (manual ? 7 * 24 : 24) * HOUR;
  const today = istDate(now);
  const due: DueAlert[] = [];
  const push = (b: AlertBooking, kind: AlertKind) => {
    if (!sent.has(`${b.id}:${kind}`)) due.push({ bookingId: b.id, kind, text: alertText(kind, b) });
  };

  for (const b of bookings) {
    if (b.status === "cancelled") {
      const told = sent.has(`${b.id}:new_booking`) || sent.has(`${b.id}:checkin_eve`);
      if (told && b.checkOut > today) push(b, "cancelled");
      continue;
    }
    if (b.status !== "confirmed") continue;

    if (now.getTime() - b.createdAt.getTime() < newWindow && b.checkOut > today) {
      push(b, "new_booking");
    }

    const checkinEve = istAt(addDays(b.checkIn, -1), EVE_HOUR);
    const checkinAt = istAt(b.checkIn, 12);
    if (now >= checkinEve && now < checkinAt && b.createdAt < checkinEve) {
      push(b, "checkin_eve");
    }

    const checkoutEve = istAt(addDays(b.checkOut, -1), EVE_HOUR);
    const checkoutAt = istAt(b.checkOut, 11);
    if (now >= checkoutEve && now < checkoutAt) {
      push(b, "checkout_eve");
    }

    // Flow v2 (owner's step 10): the caretaker is reminded on the morning of check-out too.
    if (options.checkoutDay && now >= istAt(b.checkOut, 9) && now < checkoutAt) {
      push(b, "checkout_day");
    }
  }

  return due;
}

/** "+91 78726 85558" / "7872685558" -> "+917872685558", or null. */
export function toE164(raw: string | null | undefined): string | null {
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length === 10) digits = `91${digits}`;
  return digits.length >= 11 && digits.length <= 15 ? `+${digits}` : null;
}

/* ------------------------------------------------------------------
 * Every booking, on demand. The queue above lists only what is due now; the
 * owner also wants to open any upcoming booking and tell the caretaker about
 * it whenever they choose. These rules say which messages make sense for a
 * booking today and which one to offer first. Same texts as above, so the
 * caretaker never sees an amount.
 * ------------------------------------------------------------------ */

export type CaretakerMessageState = { status: "sent" | "skipped"; at: Date | null; how: "manual" | "automatic" };

export type BookingCaretakerMessage = {
  kind: AlertKind;
  label: string;
  text: string;
  done: CaretakerMessageState | null;
};

export type BookingCaretakerCard = {
  bookingId: string;
  guestName: string | null;
  checkIn: string;
  checkOut: string;
  status: "confirmed" | "cancelled";
  source: string;
  /** "Arrives tomorrow", "Staying now", "In 12 days"… */
  when: string;
  /** The message to offer first: what is due, else the booking itself if she has not been told. */
  suggested: AlertKind | null;
  messages: BookingCaretakerMessage[];
};

export const KIND_LABEL: Record<AlertKind, string> = {
  new_booking: "New booking",
  checkin_eve: "Arriving tomorrow",
  checkout_eve: "Leaving tomorrow",
  checkout_day: "Leaving today",
  cancelled: "Cancelled",
};

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);
}

function whenLabel(b: AlertBooking, today: string): string {
  if (b.status === "cancelled") return "Cancelled";
  if (today >= b.checkIn && today < b.checkOut) return "Staying now";
  if (today === b.checkOut) return "Leaves today";
  const days = daysBetween(today, b.checkIn);
  if (days === 0) return "Arrives today";
  if (days === 1) return "Arrives tomorrow";
  return `In ${days} days`;
}

/**
 * One card per booking that has not ended: confirmed bookings, and cancelled
 * ones the caretaker had been told about. `done` maps "bookingId:kind" to what
 * already happened (sent by the owner, skipped, or sent automatically).
 */
export function bookingCaretakerCards(
  bookings: AlertBooking[],
  done: ReadonlyMap<string, CaretakerMessageState>,
  now: Date,
): BookingCaretakerCard[] {
  const today = istDate(now);
  const due = new Map(dueAlerts(bookings, new Set(done.keys()), now, { manual: true }).map((a) => [a.bookingId, a.kind]));
  const cards: BookingCaretakerCard[] = [];

  for (const b of bookings) {
    if (b.checkOut < today) continue;
    const state = (kind: AlertKind) => done.get(`${b.id}:${kind}`) ?? null;
    let kinds: AlertKind[];
    if (b.status === "cancelled") {
      const told = state("new_booking")?.status === "sent" || state("checkin_eve")?.status === "sent";
      if (!told || b.checkOut <= today) continue;
      kinds = ["cancelled"];
    } else if (b.status === "confirmed") {
      kinds = ["new_booking"];
      if (today < b.checkIn) kinds.push("checkin_eve");
      kinds.push("checkout_eve");
    } else {
      continue;
    }

    const messages = kinds.map((kind) => ({ kind, label: KIND_LABEL[kind], text: alertText(kind, b), done: state(kind) }));
    const suggested =
      due.get(b.id) ?? (b.status === "confirmed" && !state("new_booking") ? "new_booking" : b.status === "cancelled" && !state("cancelled") ? "cancelled" : null);

    cards.push({
      bookingId: b.id,
      guestName: b.guestName,
      checkIn: b.checkIn,
      checkOut: b.checkOut,
      status: b.status,
      source: SOURCE_LABEL[b.source] ?? b.source,
      when: whenLabel(b, today),
      suggested,
      messages,
    });
  }

  return cards.sort((a, b) => (a.checkIn === b.checkIn ? a.checkOut.localeCompare(b.checkOut) : a.checkIn.localeCompare(b.checkIn)));
}
