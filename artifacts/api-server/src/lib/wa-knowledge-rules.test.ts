import test from "node:test";
import assert from "node:assert/strict";
import { isValidKnowledgeCandidateId, isStale, reviewByFrom, REVIEW_DAYS, pickNudges } from "./wa-knowledge-rules.ts";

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

test("nudges new mined suggestions once and facts nearing review at most weekly", () => {
  const now = new Date("2026-12-10T00:00:00Z");
  const soon = "2026-12-20T00:00:00Z";
  const list = [
    { id: "a", status: "pending", kind: "mined" }, { id: "b", status: "pending", kind: "mined", nudgedAt: "2026-12-09T00:00:00Z" },
    { id: "c", status: "pending" }, { id: "d", status: "approved", reviewBy: soon },
    { id: "e", status: "approved", reviewBy: soon, nudgedAt: "2026-12-08T00:00:00Z" },
    { id: "f", status: "approved", reviewBy: "2027-06-01T00:00:00Z" }, { id: "g", status: "approved", reviewBy: soon, nudgedAt: "2026-12-01T00:00:00Z" },
  ];
  assert.deepEqual(pickNudges(list, now).map((e) => e.id), ["a", "d", "g"]);
  assert.equal(pickNudges(list, now, 1).length, 1);
});
