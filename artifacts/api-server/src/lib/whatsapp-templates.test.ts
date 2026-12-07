import assert from "node:assert/strict";
import { test } from "node:test";

import { buildTemplate, verificationTemplateName } from "./whatsapp-templates.ts";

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
