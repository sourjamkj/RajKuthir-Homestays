import assert from "node:assert/strict";
import test from "node:test";

import { parseBookingComPdfText } from "./bookingcom-pdf.ts";

/** Booking.com's reservation printout as pdf-text.ts lays it out (left column, then right); name and number replaced. */
const PRINTOUT = [
  "Guest information:", "RIYA SEN", "India", "Total guests:", "5 adults", "Total units/rooms:", "1",
  "Total price:", "Rs. 3,775.28", "Two-Bedroom Villa", "No meal", "Goods & services tax", "Total unit/room price",
  "",
  "Booking number:", "6400000001", "Check-in:", "Sun, Jan 10, 2027", "Check-out:", "Tue, Jan 12, 2027",
  "Length of stay:", "2 nights", "Commission:", "Rs. 539.33", "Commissionable amount:", "Rs. 3,595.50", "Rs. 179.78", "Rs. 3,775.28",
].join("\n");

test("bookingcom-pdf · reads number, dates, guest, party and money", () => {
  assert.deepEqual(parseBookingComPdfText(PRINTOUT), {
    externalRef: "6400000001",
    guestName: "Riya Sen",
    checkIn: "2027-01-10",
    checkOut: "2027-01-12",
    guests: 5,
    grossPaise: 377528,
    commissionPaise: 53933,
    cancelled: false,
  });
});

test("bookingcom-pdf · counts children, and takes day-first dates", () => {
  const text = PRINTOUT.replace("5 adults", "2 adults, 1 child").replace("Sun, Jan 10, 2027", "Sunday 10 January 2027");
  const parsed = parseBookingComPdfText(text);
  assert.equal(parsed?.guests, 3);
  assert.equal(parsed?.checkIn, "2027-01-10");
});

test("bookingcom-pdf · not a Booking.com printout, or no usable dates, gives null", () => {
  assert.equal(parseBookingComPdfText("Invoice 6400000001\nTotal price: Rs. 100"), null);
  assert.equal(parseBookingComPdfText(PRINTOUT.replace("Tue, Jan 12, 2027", "Sat, Jan 9, 2027")), null);
});

test("bookingcom-pdf · a cancelled printout is flagged", () => {
  assert.equal(parseBookingComPdfText(`${PRINTOUT}\nThis booking has been cancelled`)?.cancelled, true);
});
