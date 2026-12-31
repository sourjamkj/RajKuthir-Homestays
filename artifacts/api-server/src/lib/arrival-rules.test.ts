import test from "node:test";
import assert from "node:assert/strict";
import { arrivalProblem, cleanReference, phoneEndsWith, portalProblem, unpaidAlertSlot } from "./arrival-rules.ts";

const stay = { status: "confirmed", checkIn: "2026-12-20", checkOut: "2026-12-22", depositPaid: false, hasPhone: true, idsVerified: true };

test("arrival · the deposit link goes only on or after check-in day, before check-out, unpaid, verified", () => {
  assert.equal(arrivalProblem(stay, "2026-12-20"), null);
  assert.equal(arrivalProblem(stay, "2026-12-21"), null, "a late arrival still gets it");
  assert.match(arrivalProblem(stay, "2026-12-19")!, /checks in on/);
  assert.match(arrivalProblem(stay, "2026-12-22")!, /checked out/);
  assert.match(arrivalProblem({ ...stay, depositPaid: true }, "2026-12-20")!, /already paid/);
  assert.equal(arrivalProblem({ ...stay, idsVerified: false }, "2026-12-20"), null, "the deposit ask never waits for IDs");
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

test("arrival · unpaid-deposit escalations at 3, 6 and 9 pm", () => {
  const ist = (t: string) => new Date(`2026-12-20T${t}:00+05:30`);
  assert.equal(unpaidAlertSlot("2026-12-20", ist("14:59")), null, "the ask has only just gone");
  assert.equal(unpaidAlertSlot("2026-12-20", ist("15:00")), ":15");
  assert.equal(unpaidAlertSlot("2026-12-20", ist("19:30")), ":18");
  assert.equal(unpaidAlertSlot("2026-12-20", ist("22:00")), ":21");
});

test("the stay portal goes from check-in day, once the deposit is cleared, and not twice in ten minutes", () => {
  const now = new Date("2026-12-20T07:00:00Z");
  const paid = { ...stay, depositPaid: true };
  assert.equal(portalProblem(paid, "2026-12-20", null, now), null);
  assert.equal(portalProblem(paid, "2026-12-22", null, now), null, "check-out morning still works; the page itself closes at 11 am");
  assert.match(portalProblem(paid, "2026-12-19", null, now) ?? "", /opens on check-in day/);
  assert.match(portalProblem(paid, "2026-12-23", null, now) ?? "", /checked out/);
  assert.match(portalProblem(stay, "2026-12-20", null, now) ?? "", /deposit isn't paid/);
  assert.match(portalProblem({ ...paid, idsVerified: false }, "2026-12-20", null, now) ?? "", /IDs/);
  assert.match(portalProblem(paid, "2026-12-20", new Date("2026-12-20T06:55:00Z"), now) ?? "", /few minutes ago/);
  assert.equal(portalProblem(paid, "2026-12-20", new Date("2026-12-20T06:40:00Z"), now), null);
});
