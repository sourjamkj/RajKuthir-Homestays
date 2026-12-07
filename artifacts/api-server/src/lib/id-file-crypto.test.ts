import assert from "node:assert/strict";
import { test } from "node:test";

import { openFile, sealFile } from "./id-file-crypto.ts";

test("ID files: sealed at rest, opened on read, old plaintext rows still open", () => {
  process.env.MAIL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const sealed = sealFile(jpeg);
  assert.ok(sealed.toString("utf8").startsWith("v1."));
  assert.ok(!sealed.includes(jpeg), "plaintext bytes must not appear in the stored value");
  assert.deepEqual(openFile(sealed), jpeg);
  assert.deepEqual(openFile(jpeg), jpeg, "legacy plaintext passes through");
  assert.equal(openFile(null), null);
  delete process.env.MAIL_ENCRYPTION_KEY;
  assert.deepEqual(sealFile(jpeg), jpeg, "no key: stored as before");
});
