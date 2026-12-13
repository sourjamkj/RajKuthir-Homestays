import { test } from "node:test";
import assert from "node:assert/strict";

import { holdLength, stayFromLink } from "./book-link.ts";

const TODAY = "2026-11-30";

test("reads a full link", () => {
  assert.deepEqual(stayFromLink("?in=2026-12-03&out=2026-12-04&adults=3&children=1&pets=2", TODAY), {
    checkIn: "2026-12-03", checkOut: "2026-12-04", adults: "3", children: "1", pets: "2",
  });
});

test("party defaults to 2 adults, no children or pets", () => {
  assert.deepEqual(stayFromLink("?in=2026-12-03&out=2026-12-05", TODAY), {
    checkIn: "2026-12-03", checkOut: "2026-12-05", adults: "2", children: "0", pets: "0",
  });
});

test("ignores bad or past links", () => {
  for (const search of [
    "",
    "?in=2026-12-04&out=2026-12-03",
    "?in=2026-11-01&out=2026-11-03",
    "?in=03-12-2026&out=2026-12-04",
    "?in=2026-12-03&out=2026-12-04&adults=9",
    "?in=2026-12-03&out=2026-12-04&adults=0",
    "?in=2026-12-03&out=2026-12-04&pets=-1",
  ]) assert.equal(stayFromLink(search, TODAY), null, search);
});

test("hold length reads in hours when whole", () => {
  assert.equal(holdLength(120), "2 hours");
  assert.equal(holdLength(60), "1 hour");
  assert.equal(holdLength(45), "45 minutes");
});
