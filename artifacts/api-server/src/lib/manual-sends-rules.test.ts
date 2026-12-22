import { it } from "node:test";
import assert from "node:assert/strict";
import { manualSendCovers } from "./manual-sends-rules.ts";

it("a console send of the same template, old or new name, covers the automatic one", () => {
  assert.ok(manualSendCovers("checkin_reminder", { source: "send_template", manual: true, templateName: "rk_checkin_reminder" }));
  assert.ok(manualSendCovers("checkin_deposit", { source: "send_template", manual: true, templateName: "rk_deposit_due_v2" }));
  assert.ok(manualSendCovers("verification_reminder", { source: "send_template", manual: true, templateName: "rk_verification_reminder_deposit" }));
  assert.ok(manualSendCovers("review_request", { source: "send_template", manual: true, templateName: "rk_review_pet_btn" }));
  assert.ok(!manualSendCovers("checkout_today", { source: "send_template", manual: true, templateName: "rk_checkin_reminder" }));
});

it("the stay page counts as the deposit ask until paid, then as the welcome", () => {
  assert.ok(manualSendCovers("checkin_deposit", { kind: "stay_page", depositPaid: false }));
  assert.ok(!manualSendCovers("checkin_welcome", { kind: "stay_page", depositPaid: false }));
  assert.ok(manualSendCovers("checkin_welcome", { kind: "stay_page", depositPaid: true }));
});

it("the automation's own sends and other messages never count", () => {
  assert.ok(!manualSendCovers("checkin_reminder", { source: "send_template", templateName: "rk_checkin_reminder_v2" }));
  assert.ok(!manualSendCovers("checkin_welcome", { source: "notifications", kind: "checkin_welcome" }));
  assert.ok(manualSendCovers("balance_due", { source: "owner_inbox", kind: "extra_payment" }));
  assert.ok(!manualSendCovers("balance_due", null));
});
