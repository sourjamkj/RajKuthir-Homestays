import { test } from "node:test";
import assert from "node:assert/strict";
import { guestLookupPhones, whatsappReadyPhone } from "./phone-format.ts";

test("a bare Indian mobile gains +91", () => {
  assert.equal(whatsappReadyPhone("98765 43210"), "+919876543210");
});

test("+91, 91 and a leading 0 all land on the same number", () => {
  assert.equal(whatsappReadyPhone("+91 98765-43210"), "+919876543210");
  assert.equal(whatsappReadyPhone("919876543210"), "+919876543210");
  assert.equal(whatsappReadyPhone("09876543210"), "+919876543210");
});

test("a foreign number keeps its own country code", () => {
  assert.equal(whatsappReadyPhone("+44 7700 900123"), "+447700900123");
});

test("too short or too long is refused rather than guessed", () => {
  assert.equal(whatsappReadyPhone("12345"), null);
  assert.equal(whatsappReadyPhone("1234567890123456"), null);
  assert.equal(whatsappReadyPhone(""), null);
});

test("a guest lookup tries every shape the phone may have been saved in", () => {
  const variants = guestLookupPhones("+91 98765-43210");
  assert.ok(variants.includes("9876543210"), "the ten digits the onboarding form stores");
  assert.ok(variants.includes("919876543210"), "the channel's own digits");
  assert.ok(variants.includes("+91 98765-43210"), "exactly as typed, in case it was stored raw");
});

test("a leading zero is tried with and without it", () => {
  const variants = guestLookupPhones("09876543210");
  assert.ok(variants.includes("9876543210"));
  assert.ok(variants.includes("+919876543210"));
});

test("nonsense that is not a phone number yields no lookup at all", () => {
  assert.deepEqual(guestLookupPhones(""), []);
  assert.deepEqual(guestLookupPhones(null), []);
  assert.deepEqual(guestLookupPhones("12345"), []);
});
