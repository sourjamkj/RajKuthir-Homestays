import { test } from "node:test";
import assert from "node:assert/strict";

import { editLines, editVia } from "./booking-edits-rules.ts";

test("changes read as plain lines, money in rupees, in the form's order", () => {
  const lines = editLines({
    received_paise: { from: 1000000, to: 1378400 },
    pets: { from: null, to: 0 },
    guest_phone: { from: "+9198745 87608", to: "+91 98745 87608" },
  });
  assert.deepEqual(lines, [
    { field: "Phone", from: "+9198745 87608", to: "+91 98745 87608" },
    { field: "Pets", from: "empty", to: "0" },
    { field: "Received", from: "₹10,000", to: "₹13,784" },
  ]);
});

test("a column without a label still reads plainly", () => {
  assert.deepEqual(editLines({ enquiry_id: { from: null, to: "e1" } }), [{ field: "Enquiry id", from: "empty", to: "e1" }]);
});

test("who made an edit: only known names, otherwise the site", () => {
  assert.equal(editVia("console"), "console");
  assert.equal(editVia("Claude"), "Claude");
  assert.equal(editVia("'; drop table"), "site");
  assert.equal(editVia(null), "site");
});
