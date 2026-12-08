import test from "node:test";
import assert from "node:assert/strict";
import { isValidKnowledgeCandidateId, isStale, reviewByFrom, REVIEW_DAYS, pickNudges, isQuietHourIST } from "./wa-knowledge-rules.ts";

test("accepts stable seeded knowledge candidate IDs", () => {
  for (const id of [
    "rk-pet-policy-v1",
    "rk-checkin-policy-v1",
    "rk-breakfast-policy-v1",
    "rk-occupancy-policy-v1",
  ]) assert.equal(isValidKnowledgeCandidateId(id), true, id);
});

test("accepts UUIDs generated for newly submitted candidates", () => {
  assert.equal(isValidKnowledgeCandidateId("550e8400-e29b-41d4-a716-446655440000"), true);
});

test("rejects empty, malformed, oversized, or path-like IDs", () => {
  for (const id of [
    "", "-starts-with-hyphen", "_starts-with-underscore", "../breakfast",
    "id/approve", "contains space", "x".repeat(101), null, undefined, 42,
  ]) assert.equal(isValidKnowledgeCandidateId(id), false, String(id));
});

test("approved facts go stale after the review date, legacy ones never do", () => {
  const by = reviewByFrom("2026-12-01T00:00:00.000Z");
  assert.equal(Date.parse(by) - Date.parse("2026-12-01T00:00:00.000Z"), REVIEW_DAYS * 86_400_000);
  assert.equal(isStale({ reviewBy: by }, new Date("2027-01-01")), false);
  assert.equal(isStale({ reviewBy: by }, new Date("2027-06-01")), true);
  assert.equal(isStale({}, new Date("2030-01-01")), false);
});

test("nudges: first prompt, then every 3 h up to 8 times, then weekly", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const soon = "2026-12-20T00:00:00Z";
  const ago = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
  const list = [
    { id: "new", status: "pending", kind: "mined" },
    { id: "2h", status: "pending", kind: "mined", nudgedAt: ago(2), nudgeCount: 1 },
    { id: "3h", status: "pending", kind: "mined", nudgedAt: ago(3), nudgeCount: 1 },
    { id: "capped", status: "pending", kind: "mined", nudgedAt: ago(30), nudgeCount: 8 },
    { id: "week", status: "pending", kind: "mined", nudgedAt: ago(24 * 8), nudgeCount: 8 },
    { id: "manual", status: "pending" }, { id: "far", status: "approved", reviewBy: "2027-06-01T00:00:00Z" },
    { id: "exp", status: "approved", reviewBy: soon }, { id: "rejected", status: "rejected", kind: "mined" },
  ];
  assert.deepEqual(pickNudges(list, now, 10).map((e) => e.id), ["new", "3h", "week", "exp"]);
  assert.equal(pickNudges(list, now, 1).length, 1);
});

test("quiet hours are 11 pm to 7 am India time", () => {
  assert.equal(isQuietHourIST(new Date("2026-12-10T17:30:00Z")), true); // 11:00 pm IST
  assert.equal(isQuietHourIST(new Date("2026-12-10T01:30:00Z")), false); // 7:00 am IST
  assert.equal(isQuietHourIST(new Date("2026-12-10T00:30:00Z")), true); // 6:00 am IST
  assert.equal(isQuietHourIST(new Date("2026-12-10T10:00:00Z")), false);
});
