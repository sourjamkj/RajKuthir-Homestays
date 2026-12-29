import { test } from "node:test";
import assert from "node:assert/strict";

import { nextStep, stayChecklist, type GuestFileBooking, type GuestFileQuote } from "./guest-file.ts";

const booking = (over: Partial<GuestFileBooking> = {}): GuestFileBooking => ({
  reference: "RK1219",
  source: "website",
  checkIn: "2026-12-19",
  checkOut: "2026-12-21",
  status: "confirmed",
  grossPaise: 690_000,
  receivedPaise: 300_000,
  depositStatus: "pending",
  guests: 3,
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

const chatQuote: GuestFileQuote = {
  checkIn: "2026-12-20",
  checkOut: "2026-12-22",
  adults: 4,
  children: 0,
  pets: 1,
  totalPaise: 735_000,
  advancePaise: 367_500,
  channel: "whatsapp",
  sentBy: "hermes",
  sentAt: "2026-12-15T08:17:13Z",
};

test("a chat quote with no enquiry behind it shows as sent, before any hold", () => {
  const step = nextStep({ booking: null, enquiry: null, failed: [], today, quote: chatQuote });
  assert.equal(step.text, "Quote sent. Waiting for the advance.");
  assert.equal(step.detail, "₹3,675 advance on ₹7,350.");
  assert.deepEqual(stayChecklist(null, null, chatQuote)[0], { label: "Quote sent", state: "done", value: "₹7,350" });
});

test("the newest logged quote wins over an older enquiry quote", () => {
  const enquiry = { status: "contacted", quotedTotalPaise: 800_000, quotedAdvancePaise: 400_000 };
  assert.equal(nextStep({ booking: null, enquiry, failed: [], today, quote: chatQuote }).detail, "₹3,675 advance on ₹7,350.");
  assert.equal(stayChecklist(null, { ...enquiry, quotedTotalPaise: null, quotedAdvancePaise: null }, chatQuote)[0]!.state, "done");
});

test("a channel stay paid in full shows the channel's fees and the payout, not part paid", () => {
  const rows = stayChecklist(booking({ source: "airbnb", grossPaise: 1_260_000, receivedPaise: 1_014_000 }), null);
  assert.equal(rows[1]!.state, "done");
  assert.equal(rows[1]!.value, "₹12,600 via Airbnb · its fees ₹2,460 · your payout ₹10,140");
});

test("IDs are counted against the guests booked, not the files that happened to arrive", () => {
  const b = booking({ guests: 4, depositStatus: "paid" });
  assert.equal(nextStep({ booking: b, enquiry: null, failed: [], today }).text, "IDs 3 of 4 verified.");
  assert.equal(stayChecklist(b, null).find((r) => r.label === "IDs verified")!.value, "3 of 4");
  assert.equal(stayChecklist(b, null).find((r) => r.label === "IDs verified")!.state, "partial");
});

test("the next step is the banner's first line, so the two can't disagree", () => {
  const ready = booking({ depositStatus: "paid" });
  const balance = { kind: "balance", title: "₹3,900 balance due at check-in", detail: "Arrives Sat, 19 Dec" };
  assert.deepEqual(nextStep({ booking: ready, enquiry: null, failed: [], today, needs: [balance] }).text, "₹3,900 balance due at check-in.");
  assert.equal(nextStep({ booking: ready, enquiry: null, failed: [], today, needs: [] }).text, "Nothing needs you for this guest.");
  const claim = nextStep({ booking: booking(), enquiry: null, failed: [], today, needs: [{ kind: "deposit_claim", title: "Deposit claimed, not yet confirmed", detail: null, claimId: "c1" }, balance] });
  assert.equal(claim.action, "deposit_claim");
  assert.equal(claim.claimId, "c1");
});
