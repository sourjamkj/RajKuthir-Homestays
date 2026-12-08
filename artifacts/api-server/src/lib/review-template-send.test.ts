import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { reviewTemplateForSend } from "./review-rules.ts";

afterEach(() => {
  delete process.env["WHATSAPP_REVIEW_TEMPLATES"];
  delete process.env["WHATSAPP_REVIEW_VARIANTS"];
});

test("v2 sends an unapproved variant as the general template", () => {
  process.env["WHATSAPP_REVIEW_TEMPLATES"] = "v2";
  assert.equal(reviewTemplateForSend("rk_review_short"), "rk_review_general");
  assert.equal(reviewTemplateForSend("rk_review_general"), "rk_review_general");
});

test("a variant listed as approved is sent as itself", () => {
  process.env["WHATSAPP_REVIEW_TEMPLATES"] = "v2";
  process.env["WHATSAPP_REVIEW_VARIANTS"] = "rk_review_general,rk_review_short";
  assert.equal(reviewTemplateForSend("rk_review_short"), "rk_review_short");
  assert.equal(reviewTemplateForSend("rk_review_pet"), "rk_review_general");
});
