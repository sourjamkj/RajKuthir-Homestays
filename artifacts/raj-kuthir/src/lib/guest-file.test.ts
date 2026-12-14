import { test } from "node:test";
import assert from "node:assert/strict";

import { moneyLines, nextStep, stayChecklist, type GuestFileBooking } from "./guest-file.ts";

const booking = (over: Partial<GuestFileBooking> = {}): GuestFileBooking => ({
  reference: "RK1219",
  source: "website",
  checkIn: "2026-12-19",
  checkOut: "2026-12-21",
  status: "confirmed",
  grossPaise: 690_000,
  receivedPaise: 300_000,
  depositStatus: "pending",
  verifiedDocs: 3,
  totalDocs: 3,
  ...over,
});
const today = "2026-12-14";

test("a failed message comes before everything else and names the message to resend", () => {
  const step = nextStep({ booking: booking(), enquiry: null, failed: [{ id: "m1", label: "Enquiry quote" }], today });
  assert.equal(step.action, "resend");
  assert.equal(step.messageId, "m1");
  assert.equal(step.text, "Enquiry quote didn't go out.");
});

test("missing IDs come before the deposit, and none uploaded counts as missing", () => {
  assert.equal(nextStep({ booking: booking({ verifiedDocs: 2 }), enquiry: null, failed: [], today }).action, "id_request");
  assert.equal(nextStep({ booking: booking({ verifiedDocs: 0, totalDocs: 0 }), enquiry: null, failed: [], today }).action, "id_request");
});

test("an unpaid deposit asks for the deposit link; a paid one after checkout asks for the refund", () => {
  assert.equal(nextStep({ booking: booking(), enquiry: null, failed: [], today }).action, "deposit_link");
  const after = nextStep({ booking: booking({ depositStatus: "paid" }), enquiry: null, failed: [], today: "2026-12-22" });
  assert.equal(after.action, null);
  assert.match(after.text, /Refund/);
});

test("a past stay never asks for IDs or a deposit", () => {
  const step = nextStep({ booking: booking({ verifiedDocs: 0, depositStatus: "none" }), enquiry: null, failed: [], today: "2026-12-30" });
  assert.equal(step.action, null);
});

test("enquiries ask for a quote, then wait for the advance; no stay asks to link one", () => {
  assert.equal(nextStep({ booking: null, enquiry: { status: "new", quotedTotalPaise: null, quotedAdvancePaise: null }, failed: [], today }).action, "quote");
  assert.equal(nextStep({ booking: null, enquiry: { status: "quoted", quotedTotalPaise: 690_000, quotedAdvancePaise: 300_000 }, failed: [], today }).action, null);
  assert.equal(nextStep({ booking: null, enquiry: null, failed: [], today }).action, "link_booking");
});

test("a cancelled booking falls back to the enquiry", () => {
  const step = nextStep({ booking: booking({ status: "cancelled" }), enquiry: { status: "new", quotedTotalPaise: null, quotedAdvancePaise: null }, failed: [], today });
  assert.equal(step.action, "quote");
});

test("checklist shows partial payment and partial IDs", () => {
  const rows = stayChecklist(booking({ verifiedDocs: 2 }), null);
  assert.deepEqual(rows.map((r) => [r.label, r.state]), [
    ["Booked", "done"],
    ["Stay paid", "partial"],
    ["IDs verified", "partial"],
    ["Deposit", "todo"],
    ["Deposit refund", "later"],
  ]);
  assert.equal(rows[1]!.value, "₹3,000 of ₹6,900");
});

test("balance is total minus received and never below zero", () => {
  assert.equal(moneyLines(booking(), null)!.total.value, "₹3,900");
  assert.equal(moneyLines(booking({ receivedPaise: 800_000 }), null)!.total.value, "₹0");
  assert.equal(moneyLines(null, null), null);
});
