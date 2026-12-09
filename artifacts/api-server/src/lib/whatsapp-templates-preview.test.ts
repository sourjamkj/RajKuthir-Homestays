import test from "node:test";
import assert from "node:assert/strict";
import { renderTemplatePreview } from "./whatsapp-templates.ts";

test("renderTemplatePreview renders full guest-facing copy instead of raw template ids", () => {
  const ver = renderTemplatePreview("rk_verification_reminder_deposit", ["Rajarshi Ghosh", "17 Dec"]);
  assert.match(ver, /Hello Rajarshi Ghosh/);
  assert.match(ver, /17 Dec/);
  assert.match(ver, /2,500/);
  assert.doesNotMatch(ver, /\[Template:/);

  const welcome = renderTemplatePreview("rk_checkin_welcome", ["Rajarshi", "+91 78726 85558"], "raj-kuthir-wifi-and-contacts.pdf");
  assert.match(welcome, /Welcome to Raj Kuthir Homestays/);
  assert.match(welcome, /Wi-Fi QR code/);
  assert.match(welcome, /raj-kuthir-wifi-and-contacts\.pdf/);
});
