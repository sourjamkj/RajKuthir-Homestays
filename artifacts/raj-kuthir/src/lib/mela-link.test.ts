import { test } from "node:test";
import assert from "node:assert/strict";

import { MELA_PATH, melaLinkShown } from "./mela-link.ts";

const during = Date.parse("2026-12-22T09:00:00Z");

test("the mela link shows on public pages during the season", () => {
  assert.equal(melaLinkShown("/", during), true);
  assert.equal(melaLinkShown("/gallery", during), true);
});

test("never on the mela page, private pages, or after the 28th ends in India", () => {
  assert.equal(melaLinkShown(MELA_PATH, during), false);
  assert.equal(melaLinkShown("/deposit", during), false);
  assert.equal(melaLinkShown("/admin/rates", during), false);
  assert.equal(melaLinkShown("/", Date.parse("2026-12-28T18:29:00Z")), true);
  assert.equal(melaLinkShown("/", Date.parse("2026-12-28T18:30:00Z")), false);
});
