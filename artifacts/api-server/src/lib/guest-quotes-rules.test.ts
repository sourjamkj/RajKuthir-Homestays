import { test } from "node:test";
import assert from "node:assert/strict";

import { isRepeatQuote, partyFromQuoteText, type QuoteRecord } from "./guest-quotes-rules.ts";
import { bookUrlFor } from "./mcp-guest-rules.ts";

const party = { checkIn: "2026-12-20", checkOut: "2026-12-22", adults: 4, children: 0, pets: 1 };

test("reads the quoted stay back from the Book & Pay link in a sent message", () => {
  const text = `Here is your stay quote…\n• Villa total: ₹7,350\n• Book direct in one step: ${bookUrlFor(party)}`;
  assert.deepEqual(partyFromQuoteText(text), party);
});

test("a message without a quote link, or with a broken one, quotes nothing", () => {
  assert.equal(partyFromQuoteText("See you on the 20th!"), null);
  assert.equal(partyFromQuoteText("https://rajkuthirhomestays.casa/#booking"), null);
  assert.equal(partyFromQuoteText("https://rajkuthirhomestays.casa/rates?in=2026-12-22&out=2026-12-20&adults=2"), null);
  assert.equal(partyFromQuoteText("https://rajkuthirhomestays.casa/rates?in=2026-12-20&out=2026-12-22&adults=0"), null);
});

test("the same stay at the same price within half an hour is one quote; anything else is a new one", () => {
  const at = new Date("2026-12-15T08:17:13Z");
  const last: QuoteRecord = { ...party, totalPaise: 735_000, advancePaise: 367_500, sentAt: at };
  const later = (min: number) => new Date(at.getTime() + min * 60_000);
  assert.equal(isRepeatQuote(null, { ...last, sentAt: later(1) }), false);
  assert.equal(isRepeatQuote(last, { ...last, sentAt: later(1) }), true);
  assert.equal(isRepeatQuote(last, { ...last, sentAt: later(31) }), false);
  assert.equal(isRepeatQuote(last, { ...last, totalPaise: 698_000, sentAt: later(2) }), false, "an offer price is a new quote");
  assert.equal(isRepeatQuote(last, { ...last, pets: 0, sentAt: later(2) }), false);
});
