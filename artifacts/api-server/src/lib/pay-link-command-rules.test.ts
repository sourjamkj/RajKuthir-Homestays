import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePayLinkCommand, payLinkProblem, payLinkRequest } from "./pay-link-command-rules.ts";

test("/paylink takes a booking, a whole-rupee amount and what it is for", () => {
  assert.deepEqual(parsePayLinkCommand("RK-26DEC-A9JDH 1500 4th guest"), { booking: "RK-26DEC-A9JDH", amountPaise: 150_000, note: "4th guest" });
  assert.deepEqual(parsePayLinkCommand(" rk-26dec-a9jdh ₹1,500  extra guest, 3 nights "), { booking: "RK-26DEC-A9JDH", amountPaise: 150_000, note: "extra guest, 3 nights" });
  assert.deepEqual(parsePayLinkCommand("5222482123 Rs.400 late checkout"), { booking: "5222482123", amountPaise: 40_000, note: "late checkout" });
  assert.ok("error" in parsePayLinkCommand(""));
  assert.ok("error" in parsePayLinkCommand("26DEC 1500 guest"), "not a booking ID");
  assert.ok("error" in parsePayLinkCommand("RK-26DEC-A9JDH 1500"), "no note");
  assert.ok("error" in parsePayLinkCommand("RK-26DEC-A9JDH 1500.50 guest"), "paise not taken");
  assert.ok("error" in parsePayLinkCommand("RK-26DEC-A9JDH 0 guest"), "zero");
  assert.ok("error" in parsePayLinkCommand("RK-26DEC-A9JDH 50001 guest"), "over the cap");
  assert.ok("error" in parsePayLinkCommand("RK-26DEC-A9JDH 1500 <>"), "a note made only of junk");
});

test("a link only for a confirmed stay that has not ended and has an RK reference", () => {
  const stay = { status: "confirmed", checkOut: "2026-12-29", reference: "RK-26DEC-A9JDH" };
  assert.equal(payLinkProblem(stay, "2026-12-21"), null);
  assert.equal(payLinkProblem(stay, "2026-12-29"), null, "check-out day still counts");
  assert.ok(payLinkProblem(stay, "2026-12-30"));
  assert.ok(payLinkProblem({ ...stay, status: "cancelled" }, "2026-12-21"));
  assert.ok(payLinkProblem({ ...stay, reference: null }, "2026-12-21"));
});

test("the Razorpay body carries the RK reference, sends nothing itself and expires in 7 days", () => {
  const now = new Date("2026-12-21T09:00:00Z");
  const body = payLinkRequest({ reference: "RK-26DEC-A9JDH", amountPaise: 150_000, note: "4th guest", now });
  assert.equal(body.amount, 150_000);
  assert.equal(body.description, "RK-26DEC-A9JDH: 4th guest");
  assert.equal(body.notes.booking_reference, "RK-26DEC-A9JDH");
  assert.deepEqual(body.notify, { sms: false, email: false });
  assert.equal(body.expire_by - Math.floor(now.getTime() / 1000), 7 * 86_400);
  assert.ok(body.reference_id.startsWith("RK-26DEC-A9JDH-") && body.reference_id.length <= 40);
});
