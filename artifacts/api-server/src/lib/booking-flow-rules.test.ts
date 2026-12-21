import test from "node:test";
import assert from "node:assert/strict";
import { bookingFlowV2On } from "./booking-flow-rules.ts";

test("booking flow v2 · off unless BOOKING_FLOW_V2=on", () => {
  assert.equal(bookingFlowV2On({}), false);
  assert.equal(bookingFlowV2On({ BOOKING_FLOW_V2: "off" }), false);
  assert.equal(bookingFlowV2On({ BOOKING_FLOW_V2: " ON " }), true);
});
