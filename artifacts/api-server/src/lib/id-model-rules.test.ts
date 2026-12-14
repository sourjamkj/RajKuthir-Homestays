import { test } from "node:test";
import assert from "node:assert/strict";

import { compareChecks, compareReads, idModelOrder, ID_DEFAULT_MODEL } from "./id-model-rules.ts";

test("Gemini first is backed up by Sonnet then Opus; Claude models stand alone", () => {
  assert.deepEqual(idModelOrder("gemini-3.6-flash"), ["gemini-3.6-flash", "claude-sonnet-5-5", "claude-opus-5-5"]);
  assert.deepEqual(idModelOrder("claude-sonnet-5-5"), ["claude-sonnet-5-5"]);
  assert.deepEqual(idModelOrder(undefined), [ID_DEFAULT_MODEL]);
  assert.deepEqual(idModelOrder("  "), [ID_DEFAULT_MODEL]);
});

const ok = { index: 1, isIdentityDocument: true, matchesExpected: true, readable: true, allCornersVisible: true, nameMatches: "yes", expired: "no" } as const;
const file = { name: "A B", idType: "aadhaar", side: "Front" } as never;

test("check comparison counts agreements and one-sided rejections", () => {
  const blurred = { ...ok, readable: false };
  assert.deepEqual(compareChecks([file, file, file], [ok, blurred, ok], [ok, ok, blurred]), {
    files: 3, same: 1, mainOnlyRejects: 1, shadowOnlyRejects: 1,
  });
});

test("read comparison ignores person numbering but not grouping", () => {
  const r = (index: number, person: number) => ({ index, person, name: "", idType: "aadhaar", side: "front", indianNational: true, under18: false }) as never;
  assert.deepEqual(compareReads([r(1, 1), r(2, 1), r(3, 2)], [r(1, 7), r(2, 7), r(3, 9)]), { files: 3, same: 3, different: 0 });
  assert.deepEqual(compareReads([r(1, 1), r(2, 1)], [r(1, 1), r(2, 2)]), { files: 2, same: 1, different: 1 });
});
