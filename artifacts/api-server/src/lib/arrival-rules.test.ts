import test from "node:test";
import assert from "node:assert/strict";
import { arrivalProblem, cleanReference, phoneEndsWith, unpaidAlertSlot } from "./arrival-rules.ts";

const stay = { status: "confirmed", checkIn: "2026-12-20", checkOut: "2026-12-22", depositPaid: false, hasPhone: true, idsVerified: true };

test("arrival · the deposit link goes only on or after check-in day, before check-out, unpaid, verified", () => {
  assert.equal(arrivalProblem(stay, "2026-12-20"), null);
  assert.equal(arrivalProblem(stay, "2026-12-21"), null, "a late arrival still gets it");
  assert.match(arrivalProblem(stay, "2026-12-19")!, /checks in on/);
  assert.match(arrivalProblem(stay, "2026-12-22")!, /checked out/);
  assert.match(arrivalProblem({ ...stay, depositPaid: true }, "2026-12-20")!, /already paid/);
  assert.match(arrivalProblem({ ...stay, idsVerified: false }, "2026-12-20")!, /IDs/);
  assert.match(arrivalProblem({ ...stay, hasPhone: false }, "2026-12-20")!, /WhatsApp/);
  assert.match(arrivalProblem({ ...stay, status: "cancelled" }, "2026-12-20")!, /isn't confirmed/);
});

test("arrival · the QR form matches the last four digits and a clean reference only", () => {
  assert.equal(phoneEndsWith("+91 98765 43210", "3210"), true);
  assert.equal(phoneEndsWith("+91 98765 43210", "1234"), false);
  assert.equal(phoneEndsWith("+91 98765 43210", "321"), false);
  assert.equal(phoneEndsWith(null, "3210"), false);
  assert.equal(cleanReference(" rk-20dec-qpnva "), "RK-20DEC-QPNVA");
  assert.equal(cleanReference("RK 20"), null);
  assert.equal(cleanReference(42), null);
});

test("arrival · unpaid-deposit escalations: noon once before, 3, 6 and 9 pm with flow v2", () => {
  const ist = (t: string) => new Date(`2026-12-20T${t}:00+05:30`);
  assert.equal(unpaidAlertSlot("2026-12-20", ist("11:59"), false), null);
  assert.equal(unpaidAlertSlot("2026-12-20", ist("12:00"), false), "");
  assert.equal(unpaidAlertSlot("2026-12-20", ist("14:59"), true), null, "the ask has only just gone");
  assert.equal(unpaidAlertSlot("2026-12-20", ist("15:00"), true), ":15");
  assert.equal(unpaidAlertSlot("2026-12-20", ist("19:30"), true), ":18");
  assert.equal(unpaidAlertSlot("2026-12-20", ist("22:00"), true), ":21");
});
