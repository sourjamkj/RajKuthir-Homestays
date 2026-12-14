import { test } from "node:test";
import assert from "node:assert/strict";

import { inboxPhone, needsYouItems, type NeedsYouInput } from "./needs-you-rules.ts";

const empty: NeedsYouInput = { today: "2026-12-14", failed: [], unmatched: [], upcoming: [], refundsDue: [], lapsingQuotes: [] };
const stay = {
  id: "b1", reference: "RK-16DEC-ABCDE", name: "Ritika", phone: "+91 90510 00237", checkIn: "2026-12-16", guests: 3,
  grossPaise: 690_000, receivedPaise: 300_000, verifiedDocs: 2, depositPaid: false,
};

test("phones become the inbox's 91 + 10 digits", () => {
  assert.equal(inboxPhone("+91 90510 00237"), "919051000237");
  assert.equal(inboxPhone("9051000237"), "919051000237");
  assert.equal(inboxPhone(""), null);
});

test("an arriving stay lists missing IDs, the deposit and the balance", () => {
  const items = needsYouItems({ ...empty, upcoming: [stay] });
  assert.deepEqual(items.map((i) => i.kind), ["ids", "deposit", "balance"]);
  assert.equal(items[0]!.title, "IDs 2 of 3 verified");
  assert.equal(items[2]!.title, "₹3,900 balance due at check-in");
  assert.equal(items[0]!.phone, "919051000237");
});

test("a ready stay needs nothing", () => {
  assert.deepEqual(needsYouItems({ ...empty, upcoming: [{ ...stay, verifiedDocs: 3, depositPaid: true, receivedPaise: 690_000 }] }), []);
});

test("things already due come before arrivals, failed messages first", () => {
  const items = needsYouItems({
    ...empty,
    upcoming: [stay],
    unmatched: [{ id: "p1", phone: "9051000237", amountPaise: 250_000, paidOn: "2026-12-14" }],
    failed: [{ id: "m1", phone: "919051000237", label: "Quote", name: null }],
    refundsDue: [{ bookingId: "b0", reference: null, name: "Arpita", phone: "9830000412", checkOut: "2026-12-14" }],
  });
  assert.deepEqual(items.slice(0, 3).map((i) => i.kind), ["failed_message", "unmatched_payment", "refund"]);
  assert.equal(items[1]!.title, "₹2,500 on Razorpay isn't on a booking");
});
