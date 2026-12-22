import { test } from "node:test";
import assert from "node:assert/strict";

import { sosAlert } from "./sos-rules.ts";

const stay = { bookingId: "b1", guestName: "Asha Roy", guestPhone: "+91 90000 00000", reference: "RK-22DEC-ABCDE" };

test("the SOS alert names the guest, the booking and the number to call", () => {
  const a = sosAlert(stay, new Date("2026-12-22T08:00:00Z"));
  assert.match(a.body, /Asha Roy \(RK-22DEC-ABCDE\)/);
  assert.match(a.body, /\+91 90000 00000/);
});

test("presses within two minutes share one alert; later ones alert again", () => {
  const t = new Date("2026-12-22T08:00:10Z").getTime();
  assert.equal(sosAlert(stay, new Date(t)).dedupeKey, sosAlert(stay, new Date(t + 60_000)).dedupeKey);
  assert.notEqual(sosAlert(stay, new Date(t)).dedupeKey, sosAlert(stay, new Date(t + 180_000)).dedupeKey);
});
