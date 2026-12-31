import test from "node:test";
import assert from "node:assert/strict";
import { renderTemplatePreview } from "./whatsapp-templates.ts";

test("renderTemplatePreview renders full guest-facing copy instead of raw template ids", () => {
  const ver = renderTemplatePreview("rk_verification_reminder_deposit", ["Rajarshi Ghosh", "17 Dec"]);
  assert.match(ver, /Hello Rajarshi Ghosh/);
  assert.match(ver, /17 Dec/);
  assert.match(ver, /Just reply here/);
  assert.doesNotMatch(ver, /\[Template:/);

  const stay = renderTemplatePreview("rk_stay_details_v2", ["Rajarshi"]);
  assert.match(stay, /Rajarshi/);
  assert.doesNotMatch(stay, /\[Template:/);
});
