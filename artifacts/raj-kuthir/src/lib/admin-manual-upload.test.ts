import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../pages/AdminGuests.tsx", import.meta.url), "utf8");

/**
 * The manual upload first shipped inside the "documents" panel, which only
 * opens from a "View N files" button that is hidden when the stay has zero
 * files — the exact stay an admin upload is for. These assertions keep the
 * control in the always-rendered action cell.
 */
test("manual upload is reachable from the row, not hidden behind the documents panel", () => {
  const actionButton = source.indexOf("button-manual-upload-${stay.bookingId}");
  const documentsPanel = source.indexOf("{isOpen && (");
  const uploadRow = source.indexOf("row-manual-upload-${stay.bookingId}");

  assert.ok(actionButton > -1, "the action cell has an upload button");
  assert.ok(documentsPanel > -1, "the documents panel is still rendered conditionally");
  assert.ok(uploadRow > -1, "the upload form has its own row");

  assert.ok(actionButton < documentsPanel, "the upload button sits in the action cell, outside the documents panel");
  assert.ok(documentsPanel < uploadRow, "the upload form is its own row after the documents row");
});

test("a whole stack is sent in one request and every file is listed back", () => {
  const form = source.slice(
    source.indexOf("row-manual-upload-${stay.bookingId}"),
    source.lastIndexOf("</Fragment>"),
  );

  // Several files in one go, not one file at a time.
  assert.match(form, /type="file"\s*\n\s*multiple/);
  assert.match(form, /Array\.from\(e\.target\.files \?\? \[\]\)/);
  assert.match(form, /and auto-sort/);

  // One request carries the whole stack to the stack endpoint.
  assert.match(source, /\/documents\/stack/);
  assert.match(source, /for \(const file of files\) formData\.append\('file', file, file\.name\)/);

  // The answer names the guest and side each file landed on.
  assert.match(form, /manualUpload\.data\.assignments\.map/);
  assert.match(form, /file\.documentType/);
  assert.doesNotMatch(form, /upi|razorpay|payment/i, "no payment details are collected here");
});
