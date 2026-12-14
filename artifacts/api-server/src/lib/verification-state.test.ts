import { test } from "node:test";
import assert from "node:assert/strict";

import { documentsSayVerified, effectiveOnboardingStatus, idsCoverParty } from "./verification-state.ts";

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

test("a stay is verified only when every listed guest has a verified ID", () => {
  assert.equal(idsCoverParty({ verifiedGuests: 1, slotted: true, partySize: 2 }), false);
  assert.equal(idsCoverParty({ verifiedGuests: 2, slotted: true, partySize: 2 }), true);
  assert.equal(idsCoverParty({ verifiedGuests: 5, slotted: true, partySize: 5 }), true);
  // No guest count, or files from before guests were told apart: the files alone decide, as before.
  assert.equal(idsCoverParty({ verifiedGuests: 0, slotted: true, partySize: null }), true);
  assert.equal(idsCoverParty({ verifiedGuests: 0, slotted: false, partySize: 3 }), true);
});

test("a stay missing a listed guest's ID never reads as verified, whatever its row or files say", () => {
  assert.equal(effectiveOnboardingStatus("verified", docs("verified"), false), "pending");
  assert.equal(effectiveOnboardingStatus("pending", docs("verified"), false), "pending");
  assert.equal(effectiveOnboardingStatus("submitted", docs("submitted"), false), "submitted");
  assert.equal(effectiveOnboardingStatus("verified", docs("verified"), true), "verified");
});
