import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePhoneCommand, phoneEnding, phoneUpdateProblem } from "./guest-phone-rules.ts";

test("/phone takes a booking ID or RK reference and an Indian mobile, in any spacing", () => {
  assert.deepEqual(parsePhoneCommand("RK-24DEC-gg6s6 +91 98765 43210"), { reference: "RK-24DEC-GG6S6", phone: "+919876543210" });
  assert.deepEqual(parsePhoneCommand("  RK-02JAN-YDX8W 9876543210 "), { reference: "RK-02JAN-YDX8W", phone: "9876543210" });
  assert.deepEqual(parsePhoneCommand("NH24124530531044 98765-43210"), { reference: "NH24124530531044", phone: "9876543210" });
  assert.deepEqual(parsePhoneCommand("#5222482123 09876543210"), { reference: "5222482123", phone: "09876543210" });
  assert.ok("error" in parsePhoneCommand(""));
  assert.ok("error" in parsePhoneCommand("24DEC 9876543210"));
  assert.ok("error" in parsePhoneCommand("RK-24DEC-GG6S6 12345"));
  assert.ok("error" in parsePhoneCommand("RK-24DEC-GG6S6"));
});

test("replies show only the last four digits", () => {
  assert.equal(phoneEnding("+91 98765 43210"), "3210");
});

test("a number goes only on a confirmed stay that has not ended and has no other number", () => {
  const stay = { status: "confirmed", checkOut: "2026-12-26", guestPhone: null };
  assert.equal(phoneUpdateProblem(stay, "9876543210", "2026-12-13"), null);
  assert.equal(phoneUpdateProblem({ ...stay, guestPhone: "+91 98765 43210" }, "9876543210", "2026-12-13"), null, "same number again is fine");
  assert.match(phoneUpdateProblem({ ...stay, guestPhone: "9000000001" }, "9876543210", "2026-12-13")!, /ending 0001/);
  assert.match(phoneUpdateProblem({ ...stay, status: "cancelled" }, "9876543210", "2026-12-13")!, /not a confirmed/);
  assert.match(phoneUpdateProblem(stay, "9876543210", "2026-12-27")!, /ended/);
});
