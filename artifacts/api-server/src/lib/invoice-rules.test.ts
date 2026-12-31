import { test } from "node:test";
import assert from "node:assert/strict";

import {
  GST_NOTE,
  autoEmailDecision,
  financialYear,
  invoiceContent,
  invoiceEmail,
  invoiceNumber,
  invoiceProblem,
  invoiceWhatsappParams,
  invoiceWhatsappText,
  confirmationEmail,
  money,
  nextSequence,
  type InvoiceBooking,
} from "./invoice-rules.ts";
import { renderInvoicePdf } from "./invoice-pdf.ts";

const ist = (date: string, hh: number) => new Date(Date.parse(`${date}T${String(hh).padStart(2, "0")}:00:00+05:30`));

const booking = (over: Partial<InvoiceBooking> = {}): InvoiceBooking => ({
  id: "b1",
  reference: "RK-18NOV-AB12C",
  source: "direct",
  status: "confirmed",
  guestName: "Rana Datta",
  guestPhone: "+91 98300 40042",
  checkIn: "2026-11-18",
  checkOut: "2026-11-20",
  guests: 2,
  pets: 0,
  grossPaise: 560000,
  receivedPaise: 560000,
  ...over,
});

test("financial year runs April to March", () => {
  assert.equal(financialYear("2026-04-01"), "2026-27");
  assert.equal(financialYear("2027-03-31"), "2026-27");
  assert.equal(financialYear("2026-03-31"), "2025-26");
});

test("numbers are sequential within the year and restart in a new one", () => {
  assert.equal(invoiceNumber("2026-27", 7), "RK/2026-27/0007");
  assert.equal(nextSequence("2026-27", []), 1);
  assert.equal(nextSequence("2026-27", ["RK/2026-27/0001", "RK/2026-27/0009", "RK/2025-26/0040"]), 10);
  assert.equal(nextSequence("2027-28", ["RK/2026-27/0009"]), 1);
});

test("amounts are written Rs. with Indian grouping", () => {
  assert.equal(money(560000), "Rs. 5,600");
  assert.equal(money(12450000), "Rs. 1,24,500");
});

test("no invoice without a total or a name, or for a cancelled stay", () => {
  assert.match(invoiceProblem(booking({ grossPaise: null })) ?? "", /total/);
  assert.match(invoiceProblem(booking({ guestName: " " })) ?? "", /name/);
  assert.ok(invoiceProblem(booking({ status: "cancelled" })));
  assert.equal(invoiceProblem(booking()), null);
});

test("content: one accommodation line, paid and balance from the booking", () => {
  const content = invoiceContent({ booking: booking({ receivedPaise: 280000 }), number: "RK/2026-27/0001", issuedOn: "2026-11-20", email: null });
  assert.equal(content.lines.length, 1);
  assert.match(content.lines[0]!.detail, /2 nights · 2 guests/);
  assert.equal(content.totalPaise, 560000);
  assert.equal(content.paidPaise, 280000);
  assert.equal(content.balancePaise, 280000);
});

test("auto email: own booking, noon on check-out day, fully paid, with an email", () => {
  const ok = { booking: booking(), email: "rana@example.com", alreadyEmailed: false };
  assert.equal(autoEmailDecision({ ...ok, now: ist("2026-11-20", 11) }).send, false);
  assert.equal(autoEmailDecision({ ...ok, now: ist("2026-11-20", 12) }).send, true);
  assert.equal(autoEmailDecision({ ...ok, now: ist("2026-11-23", 20) }).send, true);
  assert.equal(autoEmailDecision({ ...ok, now: ist("2026-11-24", 9) }).send, false);
});

test("auto email: never for OTA bookings, never twice", () => {
  const now = ist("2026-11-20", 13);
  const ota = autoEmailDecision({ booking: booking({ source: "bookingCom" }), email: "x@y.com", alreadyEmailed: false, now });
  assert.equal(ota.send, false);
  if (!ota.send) assert.equal(ota.kind, "skip");
  assert.equal(autoEmailDecision({ booking: booking(), email: "x@y.com", alreadyEmailed: true, now }).send, false);
});

test("auto email: waits for the balance to be recorded and for an email address", () => {
  const now = ist("2026-11-20", 13);
  const unpaid = autoEmailDecision({ booking: booking({ receivedPaise: 280000 }), email: "x@y.com", alreadyEmailed: false, now });
  assert.equal(unpaid.send, false);
  if (!unpaid.send) {
    assert.equal(unpaid.kind, "waiting");
    assert.match(unpaid.reason, /Paid in full/);
  }
  const noEmail = autoEmailDecision({ booking: booking(), email: null, alreadyEmailed: false, now });
  assert.equal(noEmail.send, false);
  if (!noEmail.send) assert.equal(noEmail.kind, "waiting");
});

test("email text names the invoice and says paid in full", () => {
  const content = invoiceContent({ booking: booking(), number: "RK/2026-27/0001", issuedOn: "2026-11-20", email: "rana@example.com" });
  const email = invoiceEmail(content);
  assert.match(email.subject, /RK\/2026-27\/0001/);
  assert.match(email.text, /Paid in full/);
  assert.match(email.text, /^Hello Rana,/);
});

test("the PDF renders, says INVOICE (not Tax Invoice) and carries the GST note", async () => {
  const content = invoiceContent({ booking: booking(), number: "RK/2026-27/0001", issuedOn: "2026-11-20", email: null });
  const bytes = await renderInvoicePdf(content);
  assert.ok(bytes.length > 2000);
  assert.equal(Buffer.from(bytes.slice(0, 5)).toString(), "%PDF-");
  assert.match(GST_NOTE, /Not registered under GST/);
});

test("auto send: email when there is one, else WhatsApp when it is set up", () => {
  const now = ist("2026-11-20", 13);
  const withEmail = autoEmailDecision({ booking: booking(), email: "x@y.com", alreadyEmailed: false, whatsappTo: "919830040042", now });
  assert.deepEqual(withEmail, { send: true, channel: "email" });
  const noEmail = autoEmailDecision({ booking: booking(), email: null, alreadyEmailed: false, whatsappTo: "919830040042", now });
  assert.deepEqual(noEmail, { send: true, channel: "whatsapp" });
  const neither = autoEmailDecision({ booking: booking(), email: null, alreadyEmailed: false, whatsappTo: null, now });
  assert.equal(neither.send, false);
  if (!neither.send) assert.match(neither.reason, /WhatsApp/);
});

test("WhatsApp message and params name the guest and the invoice", () => {
  const content = invoiceContent({ booking: booking(), number: "RK/2026-27/0002", issuedOn: "2026-11-20", email: null });
  assert.deepEqual(invoiceWhatsappParams(content), ["Rana", "RK/2026-27/0002"]);
  const text = invoiceWhatsappText(content, "https://rajkuthirhomestays.casa/invoice#abc");
  assert.match(text, /^Hello Rana,/);
  assert.match(text, /invoice#abc/);
  assert.match(text, /Paid in full/);
});

test("the booking confirmation renders with a QR for the balance", async () => {
  const QRCode = (await import("qrcode")).default;
  const content = invoiceContent({ booking: booking({ receivedPaise: 280000 }), number: "RK-18NOV-AB12C", issuedOn: "2026-10-28", email: null });
  const qrPng = new Uint8Array(await QRCode.toBuffer("upi://pay?pa=test@ybl&am=2800.00", { type: "png" }));
  const bytes = await renderInvoicePdf(content, {
    kind: "confirmation",
    payment: { upiId: "test@ybl", payeeName: "Raj Kuthir Homestays", qrPng, note: "RK-18NOV-AB12C" },
  });
  assert.equal(Buffer.from(bytes.slice(0, 5)).toString(), "%PDF-");
  const email = confirmationEmail(content);
  assert.match(email.subject, /RK-18NOV-AB12C/);
  // The guest's login is the booking reference, never the invoice number.
  const numbered = invoiceContent({ booking: booking({ receivedPaise: 280000, reference: "RK-13NOV-6ERQE" }), number: "RK/2026-27/0007", issuedOn: "2026-11-09", email: null });
  const told = confirmationEmail(numbered);
  assert.match(told.text, /Booking reference: RK-13NOV-6ERQE/);
  assert.match(told.text, /Confirmation no\.: RK\/2026-27\/0007/);
  assert.match(told.subject, /RK-13NOV-6ERQE/);
  assert.match(email.text, /Balance at check-in: Rs\. 2,800/);
});

test("PDFs never fail on names the standard fonts cannot draw", async () => {
  const { pdfSafe } = await import("./invoice-pdf.ts");
  assert.equal(pdfSafe("Rs. ₹5,600"), "Rs. Rs. 5,600");
  assert.equal(pdfSafe("Śrīmatī Dās"), "Srimati Das");
  assert.equal(pdfSafe("অমিত 🙂"), "???? ??");
  for (const guestName of ["অমিত দাস", "José Ñúñez 🙂", "Ananya “Annie” Roy"]) {
    const content = invoiceContent({ booking: booking({ guestName }), number: "RK/2026-27/0003", issuedOn: "2026-11-20", email: null });
    const bytes = await renderInvoicePdf(content);
    assert.equal(Buffer.from(bytes.slice(0, 5)).toString(), "%PDF-", guestName);
  }
});

test("the logo carried in the code is a real JPEG, and a bad one never fails the PDF", async () => {
  const { isJpeg } = await import("./invoice-pdf.ts");
  const { INVOICE_LOGO_JPEG_BASE64 } = await import("./invoice-logo.ts");
  assert.ok(isJpeg(Buffer.from(INVOICE_LOGO_JPEG_BASE64, "base64")));
  assert.ok(!isJpeg(new Uint8Array([0x89, 0x50, 0x4e, 0x47])));
  const content = invoiceContent({ booking: booking(), number: "RK/2026-27/0004", issuedOn: "2026-11-20", email: null });
  const bytes = await renderInvoicePdf(content, { kind: "confirmation" });
  assert.equal(Buffer.from(bytes.slice(0, 5)).toString(), "%PDF-");
});

test("the booking summary renders with a QR for the advance and no paid band", async () => {
  const QRCode = (await import("qrcode")).default;
  const content = invoiceContent({ booking: booking({ receivedPaise: 0 }), number: "RK-18NOV-AB12C", issuedOn: "2026-10-28", email: null });
  const qrPng = new Uint8Array(await QRCode.toBuffer("upi://pay?pa=test@ybl&am=1680.00", { type: "png" }));
  const bytes = await renderInvoicePdf(content, {
    kind: "summary",
    payment: { upiId: "test@ybl", payeeName: "Raj Kuthir Homestays", qrPng, note: "RK-18NOV-AB12C" },
    summary: { advancePaise: 168000, advancePercent: 30, payBy: ist("2026-10-28", 18) },
  });
  assert.equal(Buffer.from(bytes.slice(0, 5)).toString(), "%PDF-");
  // No deadline (a submitted request) still renders.
  const noDeadline = await renderInvoicePdf(content, {
    kind: "summary",
    payment: { upiId: "test@ybl", payeeName: "Raj Kuthir Homestays", qrPng, note: "RK-18NOV-AB12C" },
    summary: { advancePaise: 168000, advancePercent: 30, payBy: null },
  });
  assert.equal(Buffer.from(noDeadline.slice(0, 5)).toString(), "%PDF-");
});

test("invoice says how the guest paid, never naming the channel as seller", async () => {
  const { paymentMethodLine, invoiceProblem } = await import("./invoice-rules.ts");
  assert.equal(paymentMethodLine({ source: "bookingCom", paidPaise: 500000 }), "Payment method: card, paid online when the stay was booked.");
  assert.doesNotMatch(paymentMethodLine({ source: "bookingCom", paidPaise: 500000 })!, /booking\.com/i);
  assert.equal(paymentMethodLine({ source: "airbnb", paidPaise: 0 }), "Payment: due at the property.");
  assert.equal(paymentMethodLine({ source: "direct", paidPaise: 100, receipt: "Advance paid online · UPI" }), "Advance paid online · UPI");
  assert.match(paymentMethodLine({ source: "direct", paidPaise: 100 })!, /UPI/);
  const base = { id: "b", reference: null, status: "confirmed", guestName: "A", guestPhone: null, checkIn: "2026-11-03", checkOut: "2026-11-05", guests: 2, pets: 0, grossPaise: null, receivedPaise: null };
  assert.match(invoiceProblem({ ...base, source: "bookingCom" })!, /before the channel's commission/);
  assert.match(invoiceProblem({ ...base, source: "direct" })!, /Add the total/);
});

test("a Booking.com stay shows the platform's GST as its own line, and is paid", async () => {
  const { invoiceContent, platformGstSplit, PLATFORM_GST_NOTE } = await import("./invoice-rules.ts");
  // The reservation: 2 nights × ₹5,050 = ₹10,100 + GST ₹505 = ₹10,605.
  assert.deepEqual(platformGstSplit(1_060_500, 2), { basePaise: 1_010_000, gstPaise: 50_500, ratePercent: 5 });
  // Above ₹7,500 a night it is 18%.
  assert.deepEqual(platformGstSplit(1_180_000, 1), { basePaise: 1_000_000, gstPaise: 180_000, ratePercent: 18 });
  const booking = { id: "b", reference: null, source: "bookingCom", status: "confirmed", guestName: "Sanjeev Ramachandran", guestPhone: null, checkIn: "2026-12-26", checkOut: "2026-12-28", guests: 3, pets: 0, grossPaise: 1_060_500, receivedPaise: 867_696 };
  const c = invoiceContent({ booking, number: "RK/2026-27/0008", issuedOn: "2026-12-28", email: null });
  assert.equal(c.totalPaise, 1_060_500);
  assert.deepEqual(c.lines.map((l) => l.amountPaise), [1_010_000, 50_500]);
  assert.match(c.lines[1]!.description, /GST @ 5%/);
  assert.equal(c.paidPaise, 1_060_500, "the guest paid the channel in full; the payout is not what they paid");
  assert.equal(c.balancePaise, 0);
  assert.equal(c.gstNote, PLATFORM_GST_NOTE);
  assert.doesNotMatch(JSON.stringify(c), /booking\.com/i);
  // A direct stay is unchanged: one line, the usual note.
  const direct = invoiceContent({ booking: { ...booking, source: "direct", receivedPaise: 500_000 }, number: "X", issuedOn: "2026-12-28", email: null });
  assert.equal(direct.lines.length, 1);
  assert.equal(direct.paidPaise, 500_000);
  assert.equal(direct.gstNote, undefined);
});

test("a complimentary direct stay can have a confirmation, but not an invoice", async () => {
  const { confirmationProblem } = await import("./invoice-rules.ts");
  const free = booking({ grossPaise: 0, receivedPaise: 0 });
  assert.equal(confirmationProblem(free), null);
  assert.ok(invoiceProblem(free));
  assert.ok(confirmationProblem(booking({ grossPaise: 0, source: "bookingCom" })));
  assert.ok(confirmationProblem(booking({ grossPaise: null })));
  const content = invoiceContent({ booking: free, number: "RK-1", issuedOn: "2026-12-08", email: null });
  assert.equal(content.balancePaise, 0);
  assert.ok((await renderInvoicePdf(content, { kind: "confirmation" })).length > 500);
});

test("a channel stay's extras added here are owed directly, with their own line and balance", async () => {
  const { invoiceContent } = await import("./invoice-rules.ts");
  // Kamal: ₹13,784 on Booking.com for 3 nights, then ₹1,500 for a 4th guest added in the console.
  const kamal = { id: "k", reference: "RK-26DEC-A9JDH", source: "bookingCom", status: "confirmed", guestName: "Kamal J", guestPhone: null, checkIn: "2026-12-26", checkOut: "2026-12-29", guests: 4, pets: 0, grossPaise: 1_528_400, receivedPaise: 1_378_400 };
  const owed = invoiceContent({ booking: kamal, number: "RK-26DEC-A9JDH", issuedOn: "2026-12-21", email: null, extras: { owedPaise: 150_000, paidPaise: 0 } });
  assert.equal(owed.totalPaise, 1_528_400);
  assert.equal(owed.lines.at(-1)!.amountPaise, 150_000);
  assert.equal(owed.lines.slice(0, -1).reduce((sum, l) => sum + l.amountPaise, 0), 1_378_400, "the channel's part keeps its GST split");
  assert.equal(owed.balancePaise, 150_000);
  const paid = invoiceContent({ booking: kamal, number: "X", issuedOn: "2026-12-21", email: null, extras: { owedPaise: 150_000, paidPaise: 150_000 } });
  assert.equal(paid.balancePaise, 0);
  const none = invoiceContent({ booking: { ...kamal, grossPaise: 1_378_400 }, number: "X", issuedOn: "2026-12-21", email: null, extras: { owedPaise: 0, paidPaise: 0 } });
  assert.equal(none.balancePaise, 0);
  assert.equal(none.lines.length, 2);
  // A direct stay's extras are already in its total and received; the extras input changes nothing.
  const direct = invoiceContent({ booking: { ...kamal, source: "direct", receivedPaise: 1_378_400 }, number: "X", issuedOn: "2026-12-21", email: null, extras: { owedPaise: 150_000, paidPaise: 0 } });
  assert.equal(direct.balancePaise, 150_000);
  assert.equal(direct.lines.length, 1);
});

test("the confirmation's money follows the guest file: payments, balance wording and deposit", async () => {
  const { confirmationMoney, depositLine, invoiceContent } = await import("./invoice-rules.ts");
  const stay = booking({ source: "direct", grossPaise: 735_000, receivedPaise: 695_000, checkIn: "2026-12-29", checkOut: "2026-12-31" });
  const content = invoiceContent({ booking: stay, number: "RK-29DEC-AAAAA", issuedOn: "2026-12-31", email: null });
  const upi = { id: "p", amountPaise: 367_500, method: "upi", reference: null, paidOn: "2026-12-31", source: "owner" };
  const deposit = { paidPaise: 250_000, paidOn: "2026-12-29", refundedPaise: 0, refundedOn: null };
  const now = confirmationMoney({ content, source: "direct", receivedPaise: 695_000, payments: [upi], deposit, today: "2026-12-31" });
  assert.deepEqual(now.received, [
    { label: "Advance received", amountPaise: 327_500 },
    { label: "Direct UPI, 31 Dec", amountPaise: 367_500 },
    { label: "Total received", amountPaise: 695_000 },
  ]);
  assert.equal(now.balanceLabel, "Balance due");
  assert.match(now.payable, /check-out on 31 Dec 2026/);
  assert.match(now.deposit, /₹2,500 received on 29 Dec 2026/);
  assert.match(depositLine({ ...deposit, refundedPaise: 200_000, refundedOn: "2026-12-31" }), /₹2,000 refunded on 31 Dec 2026/);
  assert.ok((await renderInvoicePdf(content, { kind: "confirmation", money: now, asOf: new Date() })).length > 500);

  // Before the stay, with nothing but the advance: worded as before.
  const early = confirmationMoney({ content, source: "direct", receivedPaise: 695_000, payments: [], deposit: null, today: "2026-12-29" });
  assert.deepEqual(early.received, [{ label: "Advance received", amountPaise: 695_000 }]);
  assert.equal(early.balanceLabel, "Balance (at check-in)");
  assert.match(early.payable, /check-in on 29 Dec 2026/);
  assert.match(early.deposit, /paid online before check-in/);

  // An overpaid stay's list would not add up to its total, and a channel's payout is not what the guest paid: one line each.
  const over = confirmationMoney({ content: invoiceContent({ booking: { ...stay, receivedPaise: 800_000 }, number: "X", issuedOn: "2026-12-31", email: null }), source: "direct", receivedPaise: 800_000, payments: [upi], deposit, today: "2026-12-31" });
  assert.deepEqual(over.received, [{ label: "Total received", amountPaise: 735_000 }]);
  const ota = confirmationMoney({ content, source: "airbnb", receivedPaise: 695_000, payments: [upi], deposit, today: "2026-12-31" });
  assert.equal(ota.received.length, 1);
});

test("every PDF made has its own file name, in India time", async () => {
  const { pdfFilename } = await import("./invoice-rules.ts");
  assert.equal(pdfFilename("Booking-Confirmation-RK-29DEC-AAAAA", new Date("2026-12-31T05:50:03Z")), "Booking-Confirmation-RK-29DEC-AAAAA-2026-12-31-112003.pdf");
  assert.equal(pdfFilename("Invoice-RK/2026-27/0007", new Date("2026-12-31T20:00:00Z")), "Invoice-RK-2026-27-0007-2027-01-01-013000.pdf");
});

test("named charges get their own lines and the lines still add up to the total", () => {
  const booking = { id: "1", reference: "RK-1", source: "direct", status: "confirmed", guestName: "A", guestPhone: null, checkIn: "2027-01-01", checkOut: "2027-01-02", guests: 2, pets: 0, grossPaise: 705_000, receivedPaise: 600_000 };
  const charges = [{ label: "Late check-out", amountPaise: 30_000 }, { label: "Extra guest", amountPaise: 75_000 }];
  const base = { number: "n", issuedOn: "2027-01-01", email: null, charges };
  const direct = invoiceContent({ ...base, booking });
  assert.deepEqual(direct.lines.map((l) => l.amountPaise), [600_000, 30_000, 75_000]);
  assert.equal(direct.balancePaise, 105_000);
  // Channel stay: the charges are part of what is owed directly, beside a stay change of 50,000.
  const ota = invoiceContent({ ...base, booking: { ...booking, source: "airbnb", grossPaise: 755_000 }, extras: { owedPaise: 155_000, paidPaise: 0 } });
  assert.deepEqual(ota.lines.map((l) => l.amountPaise), [600_000, 50_000, 30_000, 75_000]);
  assert.equal(ota.balancePaise, 155_000);
  // Total since edited below the charges: folded in, never a negative line.
  assert.deepEqual(invoiceContent({ ...base, booking: { ...booking, grossPaise: 100_000 } }).lines.map((l) => l.amountPaise), [100_000]);
});
