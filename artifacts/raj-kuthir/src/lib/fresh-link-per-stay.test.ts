import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../pages/AdminGuests.tsx", import.meta.url), "utf8");

/**
 * Ticking "Fresh link" on one stay ticked it on every row: the checkbox read
 * one component-wide boolean. It must be kept per booking.
 */
test("the Fresh link checkbox is kept per stay, not shared by every row", () => {
  assert.doesNotMatch(source, /setForceFreshToken/);
  assert.match(source, /useState<Record<string, boolean>>\(\{\}\)/);
  assert.match(source, /checked=\{freshFor\[stay\.bookingId\] === true\}/);
  assert.match(source, /\[stay\.bookingId\]: e\.target\.checked/);
});

test("a fresh link is sent for the stay whose button was pressed", () => {
  assert.match(source, /forceFreshToken: forceFresh === true,\s*\n[^\n]*\n\s*bookingId: stay\.bookingId,/);
});
