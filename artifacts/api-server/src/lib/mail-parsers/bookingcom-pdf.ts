/**
 * Booking.com's reservation printout (the PDF the extranet downloads, named
 * after the booking number), read from its text as pdf-text.ts lays it out:
 * label on one line, value on the next.
 *
 * Unlike the emails, it carries the money: total price and commission. It
 * says nothing trustworthy about who sent it, so the save step only fills
 * gaps on a booking Booking.com's own notice already created (see
 * booking-pdf-mail.ts).
 */

export type BookingComPdf = {
  externalRef: string;
  guestName: string | null;
  checkIn: string;
  checkOut: string;
  guests: number | null;
  grossPaise: number | null;
  commissionPaise: number | null;
  cancelled: boolean;
};

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

function iso(day: string, month: string, year: string): string | null {
  const mm = MONTHS[month.toLowerCase().slice(0, 3)];
  const dd = Number(day);
  if (!mm || !Number.isInteger(dd) || dd < 1 || dd > 31) return null;
  return `${year}-${mm}-${String(dd).padStart(2, "0")}`;
}

/** "Sun, Jan 10, 2027" or "Sunday 10 January 2027" after a label. */
function dateAfter(text: string, label: string): string | null {
  const rest = new RegExp(`${label}:?\\s*(?:[A-Za-z]{3,9},?\\s+)?([^\\n]{6,30})`, "i").exec(text)?.[1] ?? "";
  const monthFirst = /^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/.exec(rest);
  if (monthFirst) return iso(monthFirst[2]!, monthFirst[1]!, monthFirst[3]!);
  const dayFirst = /^(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/.exec(rest);
  return dayFirst ? iso(dayFirst[1]!, dayFirst[2]!, dayFirst[3]!) : null;
}

/** "Rs. 3,775.28" / "₹ 3,775.28" / "INR 3775" after a label, in paise. */
function moneyAfter(text: string, label: string): number | null {
  const match = new RegExp(`${label}:?\\s*(?:Rs\\.?|₹|INR)\\s*([\\d,]+(?:\\.\\d{1,2})?)`, "i").exec(text);
  if (!match) return null;
  const rupees = Number(match[1]!.replace(/,/g, ""));
  return Number.isFinite(rupees) && rupees >= 0 ? Math.round(rupees * 100) : null;
}

function titleCase(name: string): string {
  if (name !== name.toUpperCase()) return name;
  return name.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (_, sep: string, ch: string) => sep + ch.toUpperCase());
}

export function parseBookingComPdfText(text: string): BookingComPdf | null {
  // Booking.com's own wording; a random PDF with a ten-digit number is not enough.
  if (!/Booking number/i.test(text) || !/Commission/i.test(text)) return null;

  const externalRef = /Booking number:?\s*(\d{8,12})\b/i.exec(text)?.[1];
  const checkIn = dateAfter(text, "Check-in");
  const checkOut = dateAfter(text, "Check-out");
  if (!externalRef || !checkIn || !checkOut || checkOut <= checkIn) return null;

  const rawName = /Guest (?:information|name):?\s*\n?\s*([^\n]+)/i.exec(text)?.[1]?.trim() ?? "";
  const guestName = /^[\p{L}][\p{L} .'-]{0,79}$/u.test(rawName) ? titleCase(rawName) : null;

  // "5 adults", "2 adults, 1 child": every person counts.
  const party = /Total guests:?\s*\n?\s*([^\n]+)/i.exec(text)?.[1] ?? "";
  const counts = [...party.matchAll(/(\d{1,2})\s*(?:adults?|child(?:ren)?|guests?)/gi)].map((m) => Number(m[1]));
  const guests = counts.reduce((sum, n) => sum + n, 0);

  return {
    externalRef,
    guestName,
    checkIn,
    checkOut,
    guests: guests > 0 && guests <= 30 ? guests : null,
    grossPaise: moneyAfter(text, "Total price"),
    commissionPaise: moneyAfter(text, "Commission"),
    cancelled: /\bcancell?ed\b|cancellation confirmed/i.test(text),
  };
}
