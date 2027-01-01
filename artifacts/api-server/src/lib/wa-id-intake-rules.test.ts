import test from "node:test";
import assert from "node:assert/strict";
import { chatIdCard, chatIdFilename, chatIdNote, idMime, pairSlot } from "./wa-id-intake-rules.ts";
import { readFileSync } from "node:fs";

test("only PDF, JPG and PNG are taken", () => {
  assert.equal(idMime("image/jpeg"), "image/jpeg");
  assert.equal(idMime("image/jpg"), "image/jpeg");
  assert.equal(idMime("application/pdf; charset=binary"), "application/pdf");
  assert.equal(idMime("image/webp"), null);
  assert.equal(idMime(null), null);
});

test("stored file names are plain", () => {
  assert.equal(chatIdFilename("application/pdf", "Aadhaar Ravi.pdf", "wamid.HBgM123456789"), "Aadhaar Ravi.pdf");
  assert.equal(chatIdFilename("image/jpeg", null, "wamid.HBgM123456789"), "whatsapp-id-23456789.jpg");
  assert.equal(chatIdFilename("application/pdf", "../../etc/passwd", "wamid.X12345678"), "whatsapp-id-12345678.pdf");
});

test("Hermes never hands off, never discusses the ID and never asks for it again once filed", () => {
  for (const o of ["filed", "duplicate", "complete", "unmatched", "failed"] as const) {
    const note = chatIdNote(o);
    assert.match(note, /do not hand off/i);
    assert.match(note, /Do not discuss what is on it/);
  }
  assert.match(chatIdNote("filed"), /do not ask them to upload it again/);
  assert.match(chatIdNote("filed"), /West Bengal/);
  assert.match(chatIdNote("unmatched"), /booking reference/);
});

test("only what the site couldn't file reaches the owner", () => {
  assert.equal(chatIdCard("filed", null), null);
  assert.equal(chatIdCard("duplicate", null), null);
  assert.equal(chatIdCard("complete", null), null);
  assert.match(chatIdCard("unmatched", null)!.title, /no booking found/);
  assert.match(chatIdCard("failed", "too large")!.body, /too large/);
});

test("a nameless side goes with the other side this chat just sent, and only there", () => {
  const sides = new Map([[1, new Set(["Front"])], [2, new Set(["Front", "Back"])]]);
  // Pramit sent his Aadhaar front a minute ago; the back follows with no name on it.
  assert.equal(pairSlot({ idType: "aadhaar", side: "Back" }, [{ slot: 1, idType: "aadhaar" }], sides), 1);
  // A place that already has both sides, or another ID type, doesn't take it: it is held instead.
  assert.equal(pairSlot({ idType: "aadhaar", side: "Back" }, [{ slot: 2, idType: "aadhaar" }], sides), null);
  assert.equal(pairSlot({ idType: "dl", side: "Back" }, [{ slot: 1, idType: "aadhaar" }], sides), null);
  assert.equal(pairSlot({ idType: "aadhaar", side: "Back" }, [], sides), null);
});

test("an ID side that can't be matched is held and the guest is asked for both sides together", () => {
  const note = chatIdNote("unclear");
  assert.match(note, /front and the back of that ID together/);
  assert.match(note, /not been filed and it is not rejected/);
  assert.match(note, /do not hand off/);
  assert.equal(chatIdCard("unclear", null), null);
  const intake = readFileSync(new URL("./wa-id-intake.ts", import.meta.url), "utf8");
  assert.match(intake, /holdUnsorted: true/);
  assert.match(intake, /upload\.reason === "unsorted"\) return await settle\(input, stay\.bookingId, "unclear"\)/);
  // A file nobody could read is the host's, never guessed onto a guest by its file name.
  assert.match(intake, /if \(!reads\) return await settle\(input, stay\.bookingId, "failed"/);
});

test("a nameless side two places could take is held", () => {
  const sides = new Map([[1, new Set(["Front"])], [2, new Set(["Front"])]]);
  const recent = [{ slot: 2, idType: "aadhaar" }, { slot: 1, idType: "aadhaar" }];
  assert.equal(pairSlot({ idType: "aadhaar", side: "Back" }, recent, sides), null);
});
