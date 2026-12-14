import test from "node:test";
import assert from "node:assert/strict";
import { formatRequests, guestKeyFromIg, guestKeyFromPhone, requestToUpdate, type GuestRequest } from "./guest-requests-rules.ts";

const at = new Date("2026-12-15T10:00:00Z");
const booking: GuestRequest = { id: 4, kind: "booking", status: "waiting_on_guest", note: "Hold RK-20DEC: link sent", channel: "whatsapp", updatedAt: at };
const early: GuestRequest = { id: 5, kind: "early_checkin", status: "waiting_on_host", note: "Asked for 9 am", channel: "instagram", updatedAt: at };

test("one guest key per mobile, whatever form the number is written in; Instagram has its own until linked", () => {
  assert.equal(guestKeyFromPhone("+91 98300 12345"), "p:9830012345");
  assert.equal(guestKeyFromPhone("919830012345"), "p:9830012345");
  assert.equal(guestKeyFromPhone("12345"), null);
  assert.equal(guestKeyFromIg("1739894247553909"), "ig:1739894247553909");
});

test("a booking continued on the other channel updates the same thread; a new kind opens its own", () => {
  assert.equal(requestToUpdate([booking, early], { kind: "booking" })?.id, 4);
  assert.equal(requestToUpdate([booking, early], { kind: "refund" }), null);
  assert.equal(requestToUpdate([booking, early], { requestId: 5, kind: "other" })?.id, 5);
  assert.equal(requestToUpdate([booking], { requestId: 99, kind: "booking" }), null);
});

test("the case file lists open threads with where they stand, never done ones", () => {
  const text = formatRequests([booking, early, { ...booking, id: 3, status: "done", note: "old" }], new Date("2026-12-20T10:00:00Z"));
  assert.ok(text.includes("#4 booking · waiting on the guest · Hold RK-20DEC: link sent (whatsapp)"));
  assert.ok(text.includes("#5 early checkin · waiting on our host"));
  assert.ok(!text.includes("#3"));
  assert.ok(text.includes("track_guest_request"));
  assert.ok(formatRequests([]).includes("none open"));
});

test("a request settled in the last two days is listed so the other channel doesn't answer it again", () => {
  const now = new Date("2026-12-15T12:00:00Z");
  const settled = { ...early, id: 6, status: "done" as const, note: "9 am check-in agreed", updatedAt: new Date("2026-12-15T09:00:00Z") };
  const old = { ...early, id: 7, status: "done" as const, note: "old", updatedAt: new Date("2026-12-10T09:00:00Z") };
  const text = formatRequests([booking, settled, old], now);
  assert.ok(text.includes("#6 early checkin · 9 am check-in agreed"));
  assert.ok(!text.includes("#7"));
});

