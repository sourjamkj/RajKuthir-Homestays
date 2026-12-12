import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../pages/AdminGuests.tsx", import.meta.url), "utf8");

/**
 * The manual upload shipped inside the "documents" panel, which only opens
 * from a "View N files" button that is hidden when the stay has zero files.
 * A stay awaiting its first ID therefore had no way to reach the upload form —
 * exactly the guest the owner needs it for. These assertions keep the control
 * in the always-rendered action cell, with the form in its own row.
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

test("the upload form sends the file and marks it verified through the admin endpoint", () => {
  const form = source.slice(
    source.indexOf("row-manual-upload-${stay.bookingId}"),
    source.lastIndexOf("</Fragment>"),
  );

  assert.match(form, /fd\.append\('file', form\.file\)/);
  assert.match(form, /fd\.append\('documentType', form\.documentType\)/);
  assert.match(form, /manualUpload\.mutate\(\{ bookingId: stay\.bookingId, formData: fd \}\)/);
  assert.match(form, /Upload and mark verified/);
  assert.doesNotMatch(form, /upi|razorpay|payment/i, "no payment details are collected here");
});
