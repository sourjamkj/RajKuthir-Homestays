import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./guest-onboarding-repo.ts", import.meta.url), "utf8");

/**
 * Uploading an ID for an OTA stay answered "Guest not found": the row is
 * normally created when the guest fills the pre-arrival form, and the lookup
 * used the booking's raw phone string against a table that stores ten digits.
 * Both admin uploads must go through guestForBooking, which tries every shape
 * of the number and creates the row when none matches.
 */
test("both admin upload paths resolve the guest through guestForBooking", () => {
  const calls = source.match(/const guest = await guestForBooking\(booking\);/g) ?? [];
  assert.equal(calls.length, 2, "single upload and stack upload both use it");
  assert.doesNotMatch(
    source,
    /eq\(guests\.phone, booking\.guestPhone\)/,
    "no upload path looks the guest up by the booking's raw phone string",
  );
});

test("guestForBooking creates the row when the guest has never submitted the form", () => {
  const start = source.indexOf("async function guestForBooking");
  assert.ok(start > -1, "the helper exists");
  const body = source.slice(start, source.indexOf("export async function adminUploadStack"));

  assert.match(body, /guestLookupPhones\(booking\.guestPhone\)/, "every stored shape of the number is tried");
  assert.match(body, /db\.insert\(guests\)\.values/, "a missing guest row is created, not refused");
  assert.match(body, /if \(!phones\.length\) return null/, "a booking with no phone is still refused");
});

test("the refusal names the fix instead of blaming the guest", () => {
  assert.match(source, /Add one with Edit details, then upload\./);
  assert.doesNotMatch(source, /reason: "Guest not found"/);
});
