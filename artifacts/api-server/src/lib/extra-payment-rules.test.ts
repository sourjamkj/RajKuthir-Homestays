import { test } from "node:test";
import assert from "node:assert/strict";

import { extraPaymentButtonParam, extraPaymentParams, extraPaymentText, firstNameOf } from "./extra-payment-rules.ts";

test("a channel booking's extra is asked for as a direct payment", () => {
  const text = extraPaymentText({ name: "Kamal J", amountPaise: 245000, reference: "RK-26DEC-A9JDH", channel: true });
  assert.match(text, /^Hello Kamal, the change to your stay \(ref RK-26DEC-A9JDH\) comes to \*₹2,450\*, payable directly to us and not through the booking site\./);
  assert.match(text, /Tap \*Pay ₹2,450\* below/);
});

test("a direct booking's balance reads as the balance", () => {
  assert.match(extraPaymentText({ name: null, amountPaise: 100000, reference: "RK-1", channel: false }), /^Hello there, the balance for your stay \(ref RK-1\) comes to \*₹1,000\*\./);
});

test("template parameters and the button's page", () => {
  assert.deepEqual(extraPaymentParams({ name: "Kamal J", amountPaise: 245000, reference: "RK-26DEC-A9JDH" }), ["Kamal", "2,450", "RK-26DEC-A9JDH"]);
  assert.equal(extraPaymentButtonParam("tok123"), "tok123?pay=balance");
  assert.equal(firstNameOf("  "), "there");
});
