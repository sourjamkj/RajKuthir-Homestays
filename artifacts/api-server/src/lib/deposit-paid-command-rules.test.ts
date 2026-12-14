import { test } from "node:test";
import assert from "node:assert/strict";
import { depositPaidProblem, parseDepositPaidCommand } from "./deposit-paid-command-rules.ts";

test("/depositpaid takes a booking ID or RK reference and one payment reference", () => {
  assert.deepEqual(parseDepositPaidCommand("NH73097536926144 pay_UB5F7SynQgk2Wu"), { booking: "NH73097536926144", payment: "pay_UB5F7SynQgk2Wu" });
  assert.deepEqual(parseDepositPaidCommand("  rk-12dec-gcdqk   PAY_UB5F7SynQgk2Wu "), { booking: "RK-12DEC-GCDQK", payment: "pay_UB5F7SynQgk2Wu" }, "pay_ id keeps its case after the prefix");
  assert.deepEqual(parseDepositPaidCommand("#5222482123 634810189590"), { booking: "5222482123", payment: "634810189590" }, "a UPI reference");
  assert.ok("error" in parseDepositPaidCommand(""));
  assert.ok("error" in parseDepositPaidCommand("NH73097536926144"), "no payment reference");
  assert.ok("error" in parseDepositPaidCommand("12DEC pay_UB5F7SynQgk2Wu"), "not a booking ID");
  assert.ok("error" in parseDepositPaidCommand("NH73097536926144 pay_UB5F7SynQgk2Wu extra"), "two references");
  assert.ok("error" in parseDepositPaidCommand("NH73097536926144 <script>"), "junk reference");
  assert.ok("error" in parseDepositPaidCommand("NH73097536926144 12345"), "too short for a UPI reference");
});

test("only a confirmed stay takes a deposit", () => {
  assert.equal(depositPaidProblem({ status: "confirmed" }), null);
  assert.ok(depositPaidProblem({ status: "cancelled" }));
});
