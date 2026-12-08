import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { reviewTemplateForSend } from "./review-rules.ts";

afterEach(() => {
  delete process.env["WHATSAPP_REVIEW_TEMPLATES"];
});

test("variants are sent as themselves by default", () => {
  assert.equal(reviewTemplateForSend("rk_review_short"), "rk_review_short");
  assert.equal(reviewTemplateForSend("rk_review_general"), "rk_review_general");
});

test("the old template is used only when asked for", () => {
  process.env["WHATSAPP_REVIEW_TEMPLATES"] = "legacy";
  assert.equal(reviewTemplateForSend("rk_review_pet"), "rk_review_request");
});
