import { test } from "node:test";
import assert from "node:assert/strict";
import { consentSource, isStopRequest } from "./guest-consent-rules.ts";

test("a whole-message STOP or UNSUBSCRIBE is a stop request", () => {
  for (const text of ["STOP", "stop", " Stop. ", "STOP!", "Unsubscribe", "opt-out", "Opt out", "stop all"]) {
    assert.equal(isStopRequest(text), true, text);
  }
});

test("a sentence that only contains the word is not", () => {
  for (const text of ["Can we stop by at 5?", "stop the booking", "Please don't stop", "", null, undefined, "STOPP"]) {
    assert.equal(isStopRequest(text), false, String(text));
  }
});

test("consent source defaults to the owner", () => {
  assert.equal(consentSource("whatsapp_stop"), "whatsapp_stop");
  assert.equal(consentSource("anything"), "owner");
  assert.equal(consentSource(undefined), "owner");
});
