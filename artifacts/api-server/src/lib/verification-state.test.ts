import { test } from "node:test";
import assert from "node:assert/strict";

import { documentsSayVerified, effectiveOnboardingStatus } from "./verification-state.ts";

const docs = (...statuses: string[]) => statuses.map((status) => ({ status }));

test("no documents filed means nothing to send", () => {
  assert.equal(documentsSayVerified([]), false);
});

test("an admin-uploaded stack, every file verified, is ready", () => {
  assert.equal(documentsSayVerified(docs("verified", "verified", "verified")), true);
});

test("anything rejected or still waiting is not ready", () => {
  assert.equal(documentsSayVerified(docs("verified", "rejected")), false);
  assert.equal(documentsSayVerified(docs("submitted")), false);
  assert.equal(documentsSayVerified(docs("pending")), false);
});

test("a stay whose IDs the owner uploaded reads as verified even when no row was touched", () => {
  assert.equal(effectiveOnboardingStatus(null, docs("verified")), "verified");
  assert.equal(effectiveOnboardingStatus("pending", docs("verified", "verified")), "verified");
});

test("a verified row stays verified and a block is never quietly lifted", () => {
  assert.equal(effectiveOnboardingStatus("verified", []), "verified");
  assert.equal(effectiveOnboardingStatus("blocked", docs("verified", "rejected")), "blocked");
  assert.equal(effectiveOnboardingStatus("submitted", []), "submitted");
  assert.equal(effectiveOnboardingStatus(null, []), null);
});
