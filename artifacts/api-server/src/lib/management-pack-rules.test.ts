import test from "node:test";
import assert from "node:assert/strict";
import { packDocumentsReady, packDue, packFilename, packTemplateParams, type PackBooking } from "./management-pack-rules.ts";

const b: PackBooking = { status: "confirmed", checkIn: "2026-12-17", checkOut: "2026-12-19", guestName: "Rajarshi Ghosh", guestPhone: "+919876543210" };
const ist = (s: string) => new Date(`${s}+05:30`);

test("management pack · due from noon the day before check-in until check-out, only when verified", () => {
  assert.equal(packDue(b, true, ist("2026-12-16T11:59:00")), false);
  assert.equal(packDue(b, true, ist("2026-12-16T12:00:00")), true);
  assert.equal(packDue(b, false, ist("2026-12-16T12:00:00")), false, "waits for verified IDs");
  assert.equal(packDue(b, true, ist("2026-12-18T09:00:00")), true, "verified late still goes");
  assert.equal(packDue(b, true, ist("2026-12-19T11:00:00")), false, "never after check-out");
  assert.equal(packDue({ ...b, status: "cancelled" }, true, ist("2026-12-16T13:00:00")), false);
});

test("management pack · with BOOKING_FLOW_V2 it goes as soon as the IDs are verified", () => {
  assert.equal(packDue(b, true, ist("2026-12-10T09:00:00"), true), true, "verified a week ahead goes at once");
  assert.equal(packDue(b, false, ist("2026-12-10T09:00:00"), true), false, "still waits for verified IDs");
  assert.equal(packDue(b, true, ist("2026-12-19T11:00:00"), true), false, "never after check-out");
});

test("management pack · template excludes guest count, booking reference, and money", () => {
  assert.deepEqual(packTemplateParams(b), ["Rajarshi Ghosh", "17 Dec 2026", "19 Dec 2026"]);
  assert.equal(packTemplateParams(b).length, 3);
  assert.deepEqual(packTemplateParams({ ...b, guestName: null }).slice(0, 1), ["Guest"]);
  assert.equal(packFilename(b), "guest-ids-2026-12-17.pdf");
});

test("management pack · never builds a partial pack", () => {
  assert.equal(packDocumentsReady(["verified"]), true);
  assert.equal(packDocumentsReady(["verified", "verified"]), true);
  assert.equal(packDocumentsReady([]), false);
  assert.equal(packDocumentsReady(["verified", "rejected"]), false);
  assert.equal(packDocumentsReady(["verified", "pending"]), false);
});

test("management pack · the sender never reads a money column or bypasses PDF encryption", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./management-pack.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /Paise|gross|received|commission|amount|price/i);
  assert.doesNotMatch(source, /ignoreEncryption/);
  assert.match(source, /PDFDocument\.load\(bytes\)/);
});
