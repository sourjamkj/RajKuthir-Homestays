import { test } from "node:test";
import assert from "node:assert/strict";
import { dropIds, refundNeedsOwner } from "./test-stay-rules.ts";

test("a test stay is left out and real stays are kept", () => {
  const rows = [{ id: "real-1" }, { id: "test-1" }, { id: "real-2" }];
  assert.deepEqual(dropIds(rows, new Set(["test-1"])), [{ id: "real-1" }, { id: "real-2" }]);
  assert.equal(dropIds(rows, new Set()), rows, "no test stays: the same rows, untouched");
});

test("a test stay's deposit marked paid by hand never asks for a refund; a Razorpay one still does", () => {
  const tests = new Set(["t1"]);
  assert.equal(refundNeedsOwner({ bookingId: "t1", razorpay: false }, tests), false);
  assert.equal(refundNeedsOwner({ bookingId: "t1", razorpay: true }, tests), true);
  assert.equal(refundNeedsOwner({ bookingId: "g1", razorpay: false }, tests), true);
});
