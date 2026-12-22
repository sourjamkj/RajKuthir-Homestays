import { test } from "node:test";
import assert from "node:assert/strict";

import { screenZoom } from "./screen-fit.ts";

test("a phone laid out as a desktop is scaled to fill its own width", () => {
  assert.equal(screenZoom(980, 412), 980 / 412);
});

test("normal phones, tablets and desktops are left alone", () => {
  assert.equal(screenZoom(412, 412), 1);
  assert.equal(screenZoom(360, 360), 1);
  assert.equal(screenZoom(768, 768), 1);
  assert.equal(screenZoom(1440, 1440), 1);
  assert.equal(screenZoom(980, 0), 1);
});
