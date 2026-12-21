import assert from "node:assert/strict";
import { test } from "node:test";

import { reusableBalanceLink, balanceAlertSlot, balanceRemindersOn, firstBalanceReminder, nextBalanceReminder, owedBalancePaise } from "./balance-reminder-rules.ts";

const at = (iso: string) => new Date(iso);
const stay = { source: "direct", status: "confirmed", grossPaise: 735000, receivedPaise: 250000 };

test("off unless BALANCE_REMINDERS=on", () => {
  assert.equal(balanceRemindersOn({}), false);
  assert.equal(balanceRemindersOn({ BALANCE_REMINDERS: "On " }), true);
});

test("only direct stays owe a balance; OTA gaps are commission", () => {
  assert.equal(owedBalancePaise(stay), 485000);
  assert.equal(owedBalancePaise({ ...stay, source: "makeMyTrip" }), 0);
  assert.equal(owedBalancePaise({ ...stay, status: "cancelled" }), 0);
  assert.equal(owedBalancePaise({ ...stay, receivedPaise: 800000 }), 0);
  assert.equal(owedBalancePaise({ ...stay, grossPaise: null }), 0);
  assert.equal(owedBalancePaise({ ...stay, receivedPaise: null }), 735000);
});

test("first reminder: 10 am IST the day before check-in, or at once later, never after 11 am check-out", () => {
  assert.equal(firstBalanceReminder("2026-12-20", "2026-12-22", at("2026-12-18T00:00:00Z"))?.toISOString(), "2026-12-19T04:30:00.000Z");
  const mid = at("2026-12-21T05:00:00Z");
  assert.equal(firstBalanceReminder("2026-12-20", "2026-12-22", mid)?.toISOString(), mid.toISOString());
  assert.equal(firstBalanceReminder("2026-12-20", "2026-12-22", at("2026-12-22T05:30:00Z")), null);
});

test("repeats 2 pm on check-in day, 7 pm each evening, then 8 am on check-out day, then stops", () => {
  // Sent 10 am IST Dec 19 -> 2 pm Dec 20.
  assert.equal(nextBalanceReminder("2026-12-20", "2026-12-22", at("2026-12-19T04:30:00Z"))?.toISOString(), "2026-12-20T08:30:00.000Z");
  // Sent 2 pm IST Dec 20 -> 7 pm Dec 20 -> 7 pm Dec 21 -> 8 am Dec 22 -> done.
  assert.equal(nextBalanceReminder("2026-12-20", "2026-12-22", at("2026-12-20T08:30:00Z"))?.toISOString(), "2026-12-20T13:30:00.000Z");
  assert.equal(nextBalanceReminder("2026-12-20", "2026-12-22", at("2026-12-20T13:30:00Z"))?.toISOString(), "2026-12-21T13:30:00.000Z");
  assert.equal(nextBalanceReminder("2026-12-20", "2026-12-22", at("2026-12-21T13:30:00Z"))?.toISOString(), "2026-12-22T02:30:00.000Z");
  assert.equal(nextBalanceReminder("2026-12-20", "2026-12-22", at("2026-12-22T02:30:00Z")), null);
  // A catch-up send at 6:30 pm skips the 7 pm slot.
  assert.equal(nextBalanceReminder("2026-12-20", "2026-12-22", at("2026-12-20T13:00:00Z"))?.toISOString(), "2026-12-21T13:30:00.000Z");
});

test("owner alert: 9 pm on check-in day, 9 to 11 am on check-out day", () => {
  assert.equal(balanceAlertSlot("2026-12-20", "2026-12-22", at("2026-12-20T15:00:00Z")), null);
  assert.equal(balanceAlertSlot("2026-12-20", "2026-12-22", at("2026-12-20T15:30:00Z")), "checkin");
  assert.equal(balanceAlertSlot("2026-12-20", "2026-12-22", at("2026-12-21T12:00:00Z")), null);
  assert.equal(balanceAlertSlot("2026-12-20", "2026-12-22", at("2026-12-22T03:30:00Z")), "checkout");
  assert.equal(balanceAlertSlot("2026-12-20", "2026-12-22", at("2026-12-22T05:30:00Z")), null);
});

test("online link: shared again only for the same amount with a day to spare", () => {
  const now = at("2026-12-21T10:00:00Z");
  const live = { amount_paise: 485000, expires_at: at("2026-12-27T10:00:00Z") };
  assert.equal(reusableBalanceLink([live], 485000, now), live);
  assert.equal(reusableBalanceLink([live], 235000, now), undefined, "a new amount needs a new link");
  assert.equal(reusableBalanceLink([{ ...live, expires_at: at("2026-12-22T09:00:00Z") }], 485000, now), undefined, "about to expire");
});
