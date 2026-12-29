import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (name: string) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8");

const runner = read("mail-runner.ts");
const imap = read("mail-imap.ts");
const ota = read("ota-documents.ts");
const idMail = read("guest-id-mail.ts");
const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

/**
 * Guest IDs arrive at the mailbox the site already parses, so the filing has to
 * hang off the same read. These are wiring checks: the rules themselves are
 * tested in guest-id-mail-rules.test.ts.
 */
test("the mailbox read files guest IDs as well as OTA documents", () => {
  assert.match(runner, /await saveOtaDocuments\(read\.messages\)/);
  assert.match(
    runner,
    /await fileGuestIdEmails\(read\.messages\)/,
    "IDs are filed from the same batch that was just read",
  );
  assert.ok(
    runner.indexOf("fileGuestIdEmails(read.messages)") > runner.indexOf("saveOtaDocuments(read.messages)"),
    "OTA documents first: an ID photo must never be filed as a voucher",
  );
});

test("the mail reader keeps ID photos, not only PDFs", () => {
  assert.match(imap, /image\\\/jpe\?g\|image\\\/png/i, "JPG and PNG are kept as attachments");
  assert.match(imap, /MAX_ATTACHMENT_BYTES = 15 \* 1024 \* 1024/, "a phone photo is a few megabytes");
  assert.match(imap, /\.filter\(isSentAsAttachment\)/, "Gmail attachments carry a Content-ID and must not be dropped for it");
  assert.doesNotMatch(imap, /\.filter\(\(file\) => !file\.cid\)/);
});

test("the OTA store still takes PDFs only", () => {
  assert.match(ota, /if \(!isOtaPdf\(file\)\) continue;/, "a guest's ID photo never lands in the OTA store");
});

test("ID emails the sync already passed over are re-read once, through the same filing", () => {
  assert.match(index, /scheduleGuestIdBackfill\(\);/, "the look-back runs at startup");
  assert.match(runner, /backfillGuestIdEmails\(await listForSync\(\), readSince\)/);
  assert.match(idMail, /const result = await fileGuestIdEmails\(messages\);/, "same filing, so the SHA-256 dedupe applies");
  assert.match(idMail, /mail\.backfill\.guestIds\.v1/, "remembered once done, so it runs once");
});

test("emailed IDs are read from the photos, then checked by the same rule before they are verified", () => {
  assert.match(idMail, /sortWith: async \(party, leadName\) =>/);
  assert.match(idMail, /assignmentsFromRead\(reads, files, party, leadName\)/);
  assert.match(idMail, /checkRules: true/);
  const reader = read("id-reader.ts");
  assert.doesNotMatch(reader, /logger\.\w+\([^)]*reads/, "nothing read off an ID is logged");
});

test("one ID email is handled once, and a stay's files are checked across both routes", () => {
  const repo = read("guest-onboarding-repo.ts");
  const order = ["if (await mailDone(key)) continue;", "stayIdsVerified(match.bookingId)", "hashesOnStay(match.bookingId)", "readIdFiles(files)"];
  const at = order.map((needle) => idMail.indexOf(needle));
  assert.ok(at.every((i) => i > 0), "done mark, complete-stay skip, shared list and read are all there");
  assert.deepEqual([...at].sort((a, b) => a - b), at, "nothing is sent to Claude before the cheaper checks");
  assert.match(idMail, /markMailDone\(key, upload\.held \? "held_for_review" : "filed"/);
  assert.match(repo, /const onStay = await hashesOnStay\(found\.booking\.id, replacing\);/, "the link refuses a file already on the stay");
  assert.match(repo, /INSERT INTO guest_document_hashes/, "the link records its files in the shared list");
  assert.match(repo, /await rememberHash\(inserted\.id, input\.bookingId/, "console and email uploads record theirs");
  assert.match(imap, /messageId: message\.envelope\?\.messageId/);
});
