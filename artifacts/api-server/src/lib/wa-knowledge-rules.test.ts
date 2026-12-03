import test from "node:test";
import assert from "node:assert/strict";
import { isValidKnowledgeCandidateId } from "./wa-knowledge-rules.ts";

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
