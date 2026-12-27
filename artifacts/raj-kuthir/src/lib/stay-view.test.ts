import assert from "node:assert/strict";
import { test } from "node:test";

import { clock, melaOn, nearest, shortDay, stayDates, todayInIndia, weekDay } from "./stay-view.ts";

test("dates read the same wherever the guest's phone thinks it is", () => {
  assert.equal(shortDay("2026-12-24"), "24 Dec");
  assert.equal(weekDay("2026-12-26"), "Sat 26 Dec");
  assert.equal(stayDates("2026-12-24", "2026-12-26"), "24 to 26 Dec");
  assert.equal(stayDates("2026-12-30", "2027-01-02"), "30 Dec to 2 Jan");
  assert.equal(todayInIndia(new Date("2026-12-26T19:00:00Z")), "2026-12-27");
});

test("clock times", () => {
  assert.equal(clock("11:00 AM"), "11 am");
  assert.equal(clock("12:00 PM"), "12 noon");
});

test("Poush Mela leads Explore only while it is on during the stay", () => {
  const stay = { checkIn: "2026-12-26", checkOut: "2026-12-30" };
  assert.equal(melaOn(stay, "2026-12-28"), true);
  assert.equal(melaOn(stay, "2026-12-29"), false);
  assert.equal(melaOn({ checkIn: "2027-01-05", checkOut: "2027-01-07" }, "2027-01-05"), false);
});

test("the nearest place leads the rest of the year", () => {
  assert.equal(nearest([{ distance: "~6 km" }, { distance: "~4 km" }, { distance: "~4 km", n: 2 }]).distance, "~4 km");
});
