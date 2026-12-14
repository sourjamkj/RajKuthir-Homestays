import test from "node:test";
import assert from "node:assert/strict";
import { chatIdCard, chatIdFilename, chatIdNote, idMime } from "./wa-id-intake-rules.ts";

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
