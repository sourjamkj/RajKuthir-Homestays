import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CHECK_BATCH, checkBatches, checkPrompt, expectedLine, fileProblem, idCheckOn, parseCheck, slotReasons, type ExpectedFile, type FileCheck } from "./id-check-rules.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(path.join(here, file), "utf8");

const clean = (index: number, over: Partial<FileCheck> = {}): FileCheck => ({
  index, isIdentityDocument: true, matchesExpected: true, readable: true, allCornersVisible: true, nameMatches: "yes", expired: "no", ...over,
});
const front = (slot: number, name = "Asha Roy"): ExpectedFile => ({ slot, name, idType: "aadhaar", side: "Front" });
const back = (slot: number, name = "Asha Roy"): ExpectedFile => ({ slot, name, idType: "aadhaar", side: "Back" });

test("the Claude ID check stays off unless the owner switches it on", () => {
  assert.equal(idCheckOn({}), false);
  assert.equal(idCheckOn({ ID_CLAUDE_CHECK: "true" }), false);
  assert.equal(idCheckOn({ ID_CLAUDE_CHECK: " On " }), true);
});

test("a big group's photos are read in small batches, none lost", () => {
  const files = Array.from({ length: 50 }, (_, i) => i);
  assert.deepEqual(checkBatches(files).flat(), files);
  assert.ok(checkBatches(files).every((b) => b.length <= CHECK_BATCH));
});

test("a photo of a bed is turned down as not an ID", () => {
  assert.match(fileProblem(front(1), clean(1, { isIdentityDocument: false }))!, /not a photo of an ID/);
});

test("each kind of problem gives the guest a reason they can act on", () => {
  assert.match(fileProblem(front(1), clean(1, { matchesExpected: false }))!, /not the front of an Aadhaar/);
  assert.match(fileProblem(front(1), clean(1, { readable: false }))!, /blurred or too dark/);
  assert.match(fileProblem(front(1), clean(1, { allCornersVisible: false }))!, /four corners/);
  assert.match(fileProblem(front(1), clean(1, { expired: "yes" }))!, /expired/);
  assert.match(fileProblem(front(1), clean(1, { nameMatches: "no" }))!, /does not match Asha Roy/);
});

test("a side that shows no name or no expiry is not held against the guest", () => {
  assert.equal(fileProblem(back(1), clean(1, { nameMatches: "not_shown", expired: "not_shown" })), null);
  assert.equal(fileProblem(front(1), clean(1)), null);
});

test("reasons are per guest: one guest's bad photo does not touch another guest", () => {
  const files = [front(1), back(1), front(2, "Rahul Sen"), back(2, "Rahul Sen")];
  const checks = [clean(1), clean(2, { readable: false }), clean(3), clean(4)];
  const reasons = slotReasons(files, checks);
  assert.deepEqual([...reasons.keys()], [1]);
  assert.match(reasons.get(1)!, /back is blurred/);
});

test("two problems on one guest's ID are joined into one reason", () => {
  const reasons = slotReasons([front(1), back(1)], [clean(1, { isIdentityDocument: false }), clean(2, { allCornersVisible: false })]);
  assert.match(reasons.get(1)!, /not a photo of an ID\. Please upload a clear photo of the Aadhaar\. Part of the back is cut off/);
});

test("an answer that misses a file, repeats one or invents a value is not used", () => {
  const ok = { files: [clean(1), clean(2)] };
  assert.equal(parseCheck(ok, 2)?.length, 2);
  assert.equal(parseCheck({ files: [clean(1)] }, 2), null);
  assert.equal(parseCheck({ files: [clean(1), clean(1)] }, 2), null);
  assert.equal(parseCheck({ files: [clean(1), { ...clean(2), expired: "maybe" }] }, 2), null);
});

test("the prompt asks for no ID number, name or date of birth back", () => {
  assert.match(checkPrompt(2, "2026-12-14"), /Do not copy any ID number, name or date of birth/);
  assert.match(expectedLine(1, front(1)), /front of an Aadhaar for a guest named "Asha Roy"/);
});

test("wiring · guest and emailed uploads are checked only when switched on, and a clean ID is verified by Claude", () => {
  const route = read("../routes/guest-onboarding.ts");
  assert.match(route, /idCheckOn\(\) && result\.slots\.length\s*\? await checkUploadedIds\(result\.bookingId, result\.slots\)/);
  const mail = read("guest-id-mail.ts");
  assert.match(mail, /if \(idCheckOn\(\)\) \{\s*await checkUploadedIds\(match\.bookingId/);
  const check = read("id-check.ts");
  assert.match(check, /rejectGuestDocuments\(bookingId, reason, VERIFIED_BY_CLAUDE, slot\)/, "a flagged guest is rejected alone");
  assert.match(check, /verifiedBy: VERIFIED_BY_CLAUDE/, "a clean ID is marked verified by Claude");
  assert.match(check, /markStayVerifiedFromDocuments\(bookingId, VERIFIED_BY_CLAUDE\)/, "the stay follows once every ID is verified");
  assert.match(check, /rearmIdReminder\(bookingId, auto, sendAfter\)/, "the link goes back to the guest");
  assert.doesNotMatch(check, /logger\.\w+\([^)]*(fileData|checks|reason)/, "no image or finding is logged");
});

test("a file with both sides is named as the ID, never by its stored side label", () => {
  const both = { ...front(1), side: "Front and back (PDF)" };
  for (const over of [{ readable: false }, { allCornersVisible: false }, { matchesExpected: false }, { isIdentityDocument: false }]) {
    const said = fileProblem(both, clean(1, { bothSides: true, ...over }))!;
    assert.doesNotMatch(said, /pdf|front and back/i);
  }
});
