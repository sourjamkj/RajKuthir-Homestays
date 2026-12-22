import assert from "node:assert/strict";
import { test } from "node:test";

import { buildTemplate, buttonTwin, verificationTemplateName } from "./whatsapp-templates.ts";

test("booking_received states the deposit in bold and takes four params", () => {
  const spec = buildTemplate("booking_received", { guestName: "Asha Rao", checkIn: "2026-12-20", checkOut: "2026-12-22", reference: "RK-1" } as never);
  assert.equal(spec.name, "rk_booking_received");
  assert.equal(spec.params.length, 4);
  assert.match(spec.preview, /\*₹2,500\*/);
  delete process.env["WHATSAPP_VERIFICATION_TEMPLATE"];
  assert.equal(verificationTemplateName(), "rk_verification_reminder");
  process.env["WHATSAPP_VERIFICATION_TEMPLATE"] = "rk_verification_reminder_deposit";
  assert.equal(verificationTemplateName(), "rk_verification_reminder_deposit");
  delete process.env["WHATSAPP_VERIFICATION_TEMPLATE"];
});

test("checkin_deposit asks for the bold deposit and promises the house rules after it", () => {
  const spec = buildTemplate("checkin_deposit", { guestName: "Asha Rao", checkIn: "2026-12-20", checkOut: "2026-12-22" } as never);
  assert.equal(spec.name, "rk_checkin_deposit");
  assert.equal(spec.params.length, 2);
  assert.match(spec.preview, /\*₹2,500\*/);
  assert.match(spec.preview, /house rules and Wi-Fi/);
});

test("deposit_refunded confirms the ₹2,500 refund and carries only the first name", () => {
  const spec = buildTemplate("deposit_refunded", { guestName: "Asha Rao", checkIn: "2026-12-20", checkOut: "2026-12-22" } as never);
  assert.equal(spec.name, "rk_deposit_refunded");
  assert.deepEqual(spec.params, ["Asha"]);
  assert.match(spec.preview, /\*₹2,500\*/);
});

test("review ask: new template, first name only, links are buttons", () => {
  const spec = buildTemplate("review_request", { guestName: "Asha Roy", pets: 1, checkIn: "2026-12-20", checkOut: "2026-12-22" } as never);
  assert.equal(spec?.name, "rk_review_thanks_pet");
  assert.deepEqual(spec?.params, ["Asha"]);
});

test("buttonTwin with always never leaves the link in the body, switch or not", () => {
  delete process.env["WHATSAPP_BUTTON_TEMPLATES"];
  assert.deepEqual(buttonTwin("rk_review_general", ["Asha", "https://x"], true, true), { name: "rk_review_general_btn", params: ["Asha"] });
});

test("buttonTwin is a no-op until WHATSAPP_BUTTON_TEMPLATES=on, then drops the link param", () => {
  delete process.env["WHATSAPP_BUTTON_TEMPLATES"];
  assert.deepEqual(buttonTwin("rk_review_general", ["Asha", "https://x"], true), { name: "rk_review_general", params: ["Asha", "https://x"] });
  process.env["WHATSAPP_BUTTON_TEMPLATES"] = "on";
  assert.deepEqual(buttonTwin("rk_review_general", ["Asha", "https://x"], true), { name: "rk_review_general_btn", params: ["Asha"] });
  assert.deepEqual(buttonTwin("rk_checkin_reminder", ["Asha", "9 Dec", "+91"], false), { name: "rk_checkin_reminder_btn", params: ["Asha", "9 Dec", "+91"] });
  delete process.env["WHATSAPP_BUTTON_TEMPLATES"];
});
