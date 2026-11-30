import { test } from "node:test";
import assert from "node:assert/strict";

import { applyOffer, offerPercent } from "./agent-offer-rules.ts";

const q = { nightly: [{ date: "2027-02-01", paise: 450000 }, { date: "2027-02-02", paise: 300000 }], extraGuestPaise: 50000, petPaise: 0, advancePercent: 50 };

test("steps: 0 = list price, 1 = half the cap (rounded down), 2 = the cap; no cap = no offer", () => {
  assert.deepEqual([0, 1, 2].map((s) => offerPercent(s as 0 | 1 | 2, 10)), [0, 5, 10]);
  assert.deepEqual([0, 1, 2].map((s) => offerPercent(s as 0 | 1 | 2, 15)), [0, 7, 15]);
  assert.equal(offerPercent(2, 0), 0);
});

test("10% off room nights only, whole rupees, the floor holds per night, advance recomputed", () => {
  const o = applyOffer(q, 10, 290000, false);
  // 4500 -> 4050; 3000 -> 2700 is below the 2900 floor -> 2900
  assert.equal(o.roomPaise, 405000 + 290000);
  assert.equal(o.totalPaise, 695000 + 50000);
  assert.equal(o.advancePaise, 372500);
  assert.equal(o.savedPaise, 750000 - 695000);
  assert.equal(o.balancePaise, o.totalPaise - o.advancePaise);
});

test("peak stays and nights already at the floor get nothing off", () => {
  assert.equal(applyOffer(q, 10, 290000, true).savedPaise, 0);
  const low = applyOffer({ ...q, nightly: [{ date: "2027-02-01", paise: 290000 }] }, 10, 290000, false);
  assert.deepEqual([low.savedPaise, low.percent], [0, 0]);
});
