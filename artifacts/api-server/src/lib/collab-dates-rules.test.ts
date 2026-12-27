import { test } from "node:test";
import assert from "node:assert/strict";

import { codeHolds, creatorDateAsk, creatorDatesReply, datesInText, openWeeknights } from "./collab-dates-rules.ts";
import type { IgEvent } from "./ig-rules.ts";

const msg = (text: string, direction: "in" | "echo" = "in"): IgEvent => ({ mid: text, igsid: "1", direction, msgType: "text", text, timestampMs: 0 });
const today = "2026-12-24";
// The calendar as it stood for Ani on 24 Dec 2026.
const cal = {
  taken: [{ startDate: "2026-12-26", endDate: "2026-12-29" }, { startDate: "2026-12-29", endDate: "2026-12-31" }],
  peaks: [{ startDate: "2026-12-23", endDate: "2026-12-28", label: "Poush Mela" }, { startDate: "2026-12-31", endDate: "2027-01-02", label: "New Year" }],
  held: [{ startDate: "2027-01-18", endDate: "2027-01-20" }],
};

test("dates are read with or without a month", () => {
  assert.deepEqual(datesInText("does 27th December check in work for you?", today), { from: "2026-12-27", to: null });
  assert.deepEqual(datesInText("Does 28th check in and 30th check out work then for the collaboration? 😊", today), { from: "2026-12-28", to: "2026-12-30" });
  assert.deepEqual(datesInText("how about 3rd to 5th?", "2026-12-26"), { from: "2027-01-03", to: "2027-01-05" });
  assert.equal(datesInText("I'll post 1 Reel and 5 stories", today), null);
});

test("Ani's three messages are date questions; a thanks is not", () => {
  const chat = [msg("Okay! Does 28th check in and 30th check out work then for the collaboration? 😊"), msg("We're so glad to have you.", "echo")];
  assert.deepEqual(creatorDateAsk(chat, today), { asked: { from: "2026-12-28", to: "2026-12-30" } });
  assert.deepEqual(creatorDateAsk([...chat, msg("Hi\nAny update on the date?")], today), { asked: { from: "2026-12-28", to: "2026-12-30" } });
  assert.ok(creatorDateAsk([...chat, msg("Hi\nKindly let me know by today")], today));
  assert.equal(creatorDateAsk([msg("Sure. Thanks")], today), null);
});

test("booked asked dates get open weeknights outside peaks, weekends and code-held nights", () => {
  const { reply, askedFree } = creatorDatesReply({ nights: 2, asked: { from: "2026-12-28", to: "2026-12-30" }, todayIso: today, cal });
  assert.equal(askedFree, false);
  assert.match(reply, /Mon 28 Dec to Wed 30 Dec doesn't work: the night of Mon 28 Dec is already booked/);
  assert.match(reply, /• Sun 3 Jan to Tue 5 Jan\n• Tue 5 Jan to Thu 7 Jan\n• Sun 10 Jan to Tue 12 Jan/);
  assert.match(reply, /Sourja, confirms the stay and sends your booking code/);
  for (const r of openWeeknights("2027-01-15", 2, cal, 5, 14)) assert.ok(r.endDate <= "2027-01-18" || r.startDate >= "2027-01-20", `${r.startDate} overlaps a code's fixed dates`);
});

test("free asked dates are confirmed as open, not booked; peaks and weekends are named", () => {
  assert.match(creatorDatesReply({ nights: 2, asked: { from: "2027-01-03", to: "2027-01-05" }, todayIso: today, cal }).reply, /^Good news: Sun 3 Jan to Tue 5 Jan is open/);
  assert.match(creatorDatesReply({ nights: 2, asked: { from: "2026-12-31", to: null }, todayIso: "2026-12-26", cal }).reply, /falls in our New Year peak/);
  assert.match(creatorDatesReply({ nights: 2, asked: { from: "2027-01-07", to: "2027-01-09" }, todayIso: today, cal }).reply, /Fri 8 Jan is a Friday or Saturday night/);
});

test("only a code with fixed dates holds them", () => {
  const code = { active: true, used: 0, maxUses: 1, minNights: 2, maxNights: 2, label: "x" };
  assert.deepEqual(codeHolds([{ ...code, stayFrom: "2027-01-18", stayTo: "2027-01-20" }]), [{ startDate: "2027-01-18", endDate: "2027-01-20", label: "x" }]);
  assert.deepEqual(codeHolds([{ ...code, stayFrom: "2027-01-03", stayTo: "2027-03-01" }]), []); // any 2 nights in a wide window
  assert.deepEqual(codeHolds([{ ...code, stayFrom: "2027-01-18", stayTo: "2027-01-20", used: 1 }]), []);
});
