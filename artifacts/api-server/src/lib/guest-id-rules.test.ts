import { moveTarget } from "./guest-id-rules.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  documentLabel,
  extraGuestPerNightPaise,
  partyProblem,
  missingSides,
  replacedRejections,
  requiredSides,
  type GuestSlotInput,
} from "./guest-id-rules.ts";

const card = (slot: number, over: Partial<GuestSlotInput> = {}): GuestSlotInput => ({
  slot,
  name: `Guest ${slot} Name`,
  age: "adult",
  idType: "aadhaar",
  foreign: false,
  files: [{ side: "Front" }, { side: "Back" }],
  ...over,
});

test("each ID type asks for the right photos", () => {
  assert.deepEqual(requiredSides("aadhaar", false), ["Front", "Back"]);
  assert.deepEqual(requiredSides("passport", false), ["Photo page"]);
  assert.deepEqual(requiredSides("passport", true), ["Photo page", "Indian visa"]);
  assert.deepEqual(requiredSides("school", false), ["Front"]);
});

test("the number of IDs must cover every booked guest", () => {
  assert.equal(partyProblem({ booked: 3, keptSlots: [], slots: [card(1), card(2), card(3)] }), null);
  assert.match(partyProblem({ booked: 3, keptSlots: [], slots: [card(1), card(2)] })!, /booking is for 3 guests\. Add an ID for Guest 3/);
});

test("accepted guests count toward the party on a re-upload", () => {
  assert.equal(partyProblem({ booked: 3, keptSlots: [1, 3], slots: [card(2)] }), null);
  assert.match(partyProblem({ booked: 3, keptSlots: [1], slots: [card(2)] })!, /Guest 3/);
  assert.match(partyProblem({ booked: 2, keptSlots: [1], slots: [card(1)] })!, /twice/);
});

test("a two-sided ID needs both sides, once each", () => {
  assert.match(partyProblem({ booked: 1, keptSlots: [], slots: [card(1, { files: [{ side: "Front" }] })] })!, /back of Guest 1 Name's Aadhaar/);
  assert.match(partyProblem({ booked: 1, keptSlots: [], slots: [card(1, { files: [{ side: "Front" }, { side: "Front" }, { side: "Back" }] })] })!, /Only one front/);
  assert.match(partyProblem({ booked: 1, keptSlots: [], slots: [card(1, { idType: "passport", foreign: true, files: [{ side: "Photo page" }] })] })!, /indian visa/);
});

test("children upload an ID too, from the child list", () => {
  assert.equal(partyProblem({ booked: 1, keptSlots: [], slots: [card(1, { age: "child", idType: "school", files: [{ side: "Front" }] })] }), null);
  assert.match(partyProblem({ booked: 1, keptSlots: [], slots: [card(1, { age: "child", idType: "dl" })] })!, /not accepted for a child/);
  assert.match(partyProblem({ booked: 1, keptSlots: [], slots: [card(1, { age: "adult", idType: "school", files: [{ side: "Front" }] })] })!, /not accepted for an adult/);
});

test("names and ID types are required", () => {
  assert.match(partyProblem({ booked: 1, keptSlots: [], slots: [card(1, { name: " " })] })!, /full name/);
  assert.match(partyProblem({ booked: 1, keptSlots: [], slots: [card(1, { idType: "ration" })] })!, /Choose an ID type/);
});

test("any number of guests can upload, but one cannot be skipped", () => {
  const group = Array.from({ length: 30 }, (_, i) => card(i + 1));
  assert.equal(partyProblem({ booked: 8, keptSlots: [], slots: group }), null);
  assert.equal(partyProblem({ booked: 2, keptSlots: [], slots: [card(1), card(2), card(3)] }), null);
  assert.match(partyProblem({ booked: 2, keptSlots: [], slots: [card(1), card(2), card(6)] })!, /not a guest/);
});

test("extra-guest charge follows the ladder, then the extra-guest rate", () => {
  const rates = { includedGuests: 2, ladderPaise: 20_000, ladderMax: 5, abovePaise: 75_000 };
  assert.equal(extraGuestPerNightPaise(4, 4, rates), 0);
  assert.equal(extraGuestPerNightPaise(4, 5, rates), 20_000);
  assert.equal(extraGuestPerNightPaise(4, 6, rates), 95_000);
  assert.equal(extraGuestPerNightPaise(1, 3, rates), 20_000);
});

test("document label names the guest, ID and side", () => {
  assert.equal(documentLabel(2, "aadhaar", "Back", " Riya Sen "), "Guest 2 · Aadhaar · Back – Riya Sen");
});

test("one PDF can cover both sides of an Aadhaar", async () => {
  const { PDF_BOTH_SIDES } = await import("./guest-id-rules.ts");
  assert.equal(partyProblem({ booked: 1, keptSlots: [], slots: [card(1, { files: [{ side: PDF_BOTH_SIDES }] })] }), null);
  assert.match(partyProblem({ booked: 1, keptSlots: [], slots: [card(1, { files: [{ side: PDF_BOTH_SIDES }, { side: "Back" }] })] })!, /Only one back/);
  assert.match(partyProblem({ booked: 1, keptSlots: [], slots: [card(1, { idType: "passport", files: [{ side: PDF_BOTH_SIDES }] })] })!, /photo page|not part/);
});

test("DigiLocker help stays off unless the owner switches it on", async () => {
  const { digilockerHelpOn } = await import("./guest-id-rules.ts");
  assert.equal(digilockerHelpOn({}), false);
  assert.equal(digilockerHelpOn({ DIGILOCKER_UPLOAD_HELP: "true" }), false);
  assert.equal(digilockerHelpOn({ DIGILOCKER_UPLOAD_HELP: " ON " }), true);
});

test("a rejected ID is replaced side by side, or by a whole new ID, and never by another guest's", () => {
  const row = (documentId: string, slot: number, side: string, status: string, idType: "aadhaar" | "passport" = "aadhaar") => ({ documentId, slot, side, status, idType });
  const old = [row("f", 3, "Front", "rejected"), row("b", 3, "Back", "rejected")];
  assert.deepEqual(replacedRejections([...old, row("x", 1, "Front", "verified")]), []);
  assert.deepEqual(replacedRejections([...old, row("n", 3, "Front", "submitted")]), [], "not checked yet");
  assert.deepEqual(replacedRejections([...old, row("n", 3, "Front", "verified")]), ["f"], "the back is still needed");
  assert.deepEqual(replacedRejections([...old, row("n", 3, "Front", "verified"), row("m", 3, "Back", "verified")]), ["f", "b"]);
  assert.deepEqual(replacedRejections([...old, row("n", 3, "Front and back (PDF)", "verified")]), ["f", "b"]);
  assert.deepEqual(replacedRejections([...old, row("n", 3, "Photo page", "verified", "passport")]), ["f", "b"], "another ID type");
  assert.deepEqual(replacedRejections([row("p", 1, "Photo page", "verified", "passport"), row("v", 1, "Indian visa", "rejected", "passport")]), [], "a visa is still needed");
});

test("a moved file takes the other guest's name, and a new place needs one", () => {
  const rows = [
    { documentId: "a", slot: 1, guestName: "Asha Sen" },
    { documentId: "b", slot: 1, guestName: "Ravi Sen" },
    { documentId: "c", slot: 2, guestName: "Meena Sen" },
  ];
  assert.deepEqual(moveTarget(rows, "b", null, " Ravi  Sen ", 5), { slot: 3, name: "Ravi Sen" });
  assert.deepEqual(moveTarget(rows, "b", 2, "", 5), { slot: 2, name: "Meena Sen" });
  for (const bad of [moveTarget(rows, "b", 1, "", 5), moveTarget(rows, "b", 4, "", 5), moveTarget(rows, "b", null, "", 5), moveTarget(rows, "b", null, "X", 2), moveTarget(rows, "z", 2, "", 5)]) {
    assert.ok("problem" in bad);
  }
});

test("an extra guest covers a place, and a side still owed is named", () => {
  assert.equal(partyProblem({ booked: 2, keptSlots: [3], slots: [card(1)] }), null);
  const front = { idType: "aadhaar", side: "Front", status: "verified" };
  assert.deepEqual(missingSides([front, { ...front, side: "Back", status: "rejected" }]), ["Back"]);
  assert.deepEqual(missingSides([{ ...front, side: "Front and back (PDF)" }]), []);
});
