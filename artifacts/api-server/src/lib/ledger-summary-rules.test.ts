import { test } from "node:test";
import assert from "node:assert/strict";

import { channelFeePaise, possibleDuplicates, summariseLedger, type LedgerBooking } from "./ledger-summary-rules.ts";

let n = 0;
const stay = (over: Partial<LedgerBooking>): LedgerBooking => ({
  id: `b${++n}`, reference: `RK-${n}`, source: "direct", status: "confirmed", guestName: null, guestPhone: null,
  checkIn: "2026-12-01", checkOut: "2026-12-02", grossPaise: null, commissionPaise: null, taxPaise: null, receivedPaise: null,
  ...over,
});

test("ledger: Airbnb and MMT fees are the whole gap to what reached us", () => {
  // Satavisha (Airbnb): 12,600 charged, 1,860 recorded as fee, 10,140 reached us.
  assert.equal(channelFeePaise(stay({ source: "airbnb", grossPaise: 1_260_000, commissionPaise: 186_000, receivedPaise: 1_014_000 })), 246_000);
  // MMT with commission and TDS already recorded: the recorded commission stands, TDS is not counted twice.
  assert.equal(channelFeePaise(stay({ source: "makeMyTrip", grossPaise: 845_400, commissionPaise: 179_568, taxPaise: 845, receivedPaise: 665_000 })), 179_568);
  // Nothing received yet, or a channel that invoices separately: the recorded commission only.
  assert.equal(channelFeePaise(stay({ source: "airbnb", grossPaise: 832_377 })), 0);
  assert.equal(channelFeePaise(stay({ source: "bookingCom", grossPaise: 514_500, receivedPaise: 400_000, commissionPaise: 70_000 })), 70_000);
});

test("ledger: test and cancelled stays count for nothing; upcoming and unpaid are split out", () => {
  const test1 = stay({ grossPaise: 1000, receivedPaise: 700 });
  const summary = summariseLedger({
    bookings: [
      test1,
      stay({ status: "cancelled", grossPaise: 500_000 }),
      stay({ checkIn: "2026-11-06", checkOut: "2026-11-07", grossPaise: 350_000, receivedPaise: 200_000 }),
      stay({ checkIn: "2026-12-26", checkOut: "2026-12-29", grossPaise: 1_654_500, receivedPaise: 1_554_000, source: "bookingCom" }),
      stay({ checkIn: "2026-12-29", checkOut: "2026-12-31", grossPaise: 655_000, receivedPaise: 327_500 }),
      stay({ source: "bookingCom", checkIn: "2026-10-01", checkOut: "2026-10-02" }),
    ],
    expenses: [{ spentOn: "2026-12-05", amountPaise: 200_000 }],
    deductions: [{ on: "2026-12-14", amountPaise: 50_000 }],
    testStayIds: new Set([test1.id]),
    today: "2026-12-22",
  });

  assert.equal(summary.totals.bookingCount, 4);
  assert.equal(summary.totals.grossPaise, 2_659_500);
  assert.equal(summary.totals.upcomingPaise, 2_309_500);
  // The ended direct stay owes 1,500; the upcoming one's balance is not overdue yet.
  assert.equal(summary.totals.outstandingPaise, 150_000);
  assert.deepEqual(summary.checks.outstanding.map((c) => c.amountPaise), [150_000]);
  assert.equal(summary.checks.missingCommission.length, 1);
  assert.equal(summary.totals.awaitingAmount, 1);
  assert.equal(summary.totals.damagePaise, 50_000);
  assert.equal(summary.totals.netPaise, 2_659_500 - 200_000 + 50_000);
  const dec = summary.months.find((m) => m.month === "2026-12")!;
  assert.equal(dec.netPaise, 1_654_500 + 655_000 - 200_000 + 50_000);
});

test("ledger: the same guest over the same nights is flagged, back-to-back stays are not", () => {
  const found = possibleDuplicates([
    stay({ reference: "RK-10AUG-C7B2V", source: "makeMyTrip", guestName: "Rajib Barua MMTBlack", checkIn: "2026-08-10", checkOut: "2026-08-12", grossPaise: 576_720 }),
    stay({ reference: "RK-10AUG-TQ4AX", source: "manual", guestName: "Rajib Barua", checkIn: "2026-08-10", checkOut: "2026-08-12", grossPaise: 565_600 }),
    stay({ guestName: "Somnath Sarkar", checkIn: "2026-08-12", checkOut: "2026-08-13" }),
    stay({ guestName: "Somnath Sarkar", checkIn: "2026-08-13", checkOut: "2026-08-14" }),
    stay({ guestName: "Reetuparna Bhattacharjee", checkIn: "2026-09-17", checkOut: "2026-09-24" }),
    stay({ guestName: "Bhattacharjee Reetuparna", checkIn: "2026-09-17", checkOut: "2026-09-25", source: "bookingCom" }),
    stay({ guestName: "Rana Datta", guestPhone: "+919830040042", checkIn: "2026-11-13", checkOut: "2026-11-14" }),
    stay({ guestName: "Rana Datta", guestPhone: "9830099999", checkIn: "2026-11-13", checkOut: "2026-11-14" }),
  ]);
  assert.deepEqual(found.map((d) => d.guestName), ["Rajib Barua MMTBlack", "Reetuparna Bhattacharjee"]);
  assert.equal(found[0]!.grossPaise, 565_600);
});
