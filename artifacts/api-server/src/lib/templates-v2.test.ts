import { test } from "node:test";
import assert from "node:assert/strict";

import type { Booking } from "@workspace/db";
import { buildTemplate, renderTemplatePreview, type MessageKind } from "./whatsapp-templates.ts";
import { ID_REQUEST_BODY, ID_REQUEST_TEMPLATE, NO_REPLY_NAMES, STAY_DETAILS_TEMPLATE, V2_BODIES, V2_BUTTONS, V2_NAMES, stayDetailsParams, v2Preview, v2TemplateName, variableCount } from "./templates-v2.ts";

test("the flow's guest templates always go out under their new names, and only those", () => {
  assert.equal(v2TemplateName("rk_booking_confirmation_pdf"), "rk_booking_confirmation_v2");
  assert.equal(v2TemplateName("rk_checkin_reminder_btn"), "rk_checkin_reminder_v2");
  for (const kept of ["rk_review_general_btn", "rk_balance_due", "rk_owner_new_booking", "rk_enquiry_quote", "rk_caretaker_alert"]) {
    assert.equal(v2TemplateName(kept), kept);
  }
  for (const name of Object.values(V2_NAMES)) assert.ok(V2_BODIES[name], `${name} has a body`);
  assert.ok(V2_BODIES[STAY_DETAILS_TEMPLATE]);
});

test("no body says a later step already happened", () => {
  for (const [name, body] of Object.entries(V2_BODIES)) {
    assert.doesNotMatch(body, /ID is verified|once (your )?ID is verified|Wi-Fi pack follow/i, name);
  }
});

test("Meta's rules: no variable at the start or end, none side by side, numbered 1..n", () => {
  for (const [name, body] of Object.entries({ ...V2_BODIES, [ID_REQUEST_TEMPLATE]: ID_REQUEST_BODY })) {
    assert.doesNotMatch(body.trim(), /^\{\{\d+\}\}/, `${name} starts with a variable`);
    assert.doesNotMatch(body.trim(), /\{\{\d+\}\}[.!]?$/, `${name} ends with a variable`);
    assert.doesNotMatch(body, /\}\}\s*\{\{/, `${name} has two variables side by side`);
    const numbers = [...new Set(Array.from(body.matchAll(/\{\{(\d+)\}\}/g), (m) => Number(m[1])))].sort((a, b) => a - b);
    assert.deepEqual(numbers, numbers.map((_, i) => i + 1), `${name} numbers its variables 1..n`);
    assert.ok(body.length <= 1024, `${name} fits Meta's 1,024 characters`);
  }
});

const booking = {
  id: "b1", guestName: "Riya Sen", reference: "RK-24DEC-ABCDE", checkIn: "2026-12-24", checkOut: "2026-12-26",
  guests: 2, pets: 0, source: "direct", status: "confirmed",
} as unknown as Booking;

test("each replacement takes as many variables as the old template is sent with", () => {
  const sent: [MessageKind, number][] = [
    ["booking_confirmed", 0], ["verification_reminder", 0], ["checkin_reminder", 0],
    ["checkin_deposit", 0], ["checkout_today", 0], ["booking_received", 0], ["deposit_refunded", 1],
  ];
  for (const [kind, extra] of sent) {
    const spec = buildTemplate(kind, booking);
    const v2 = V2_NAMES[spec.name]!;
    assert.equal(variableCount(V2_BODIES[v2]!), spec.params.length + extra, `${kind} -> ${v2}`);
  }
  // Book & Pay's rk_payment_received_id: name, check-in, check-out, ref, paid, balance.
  assert.equal(variableCount(V2_BODIES["rk_payment_received_v2"]!), 6);
  // The welcome row carries [name, caretaker]; the stay details template takes the name alone.
  const welcome = buildTemplate("checkin_welcome", booking);
  assert.equal(variableCount(V2_BODIES[STAY_DETAILS_TEMPLATE]!), stayDetailsParams(welcome.params).length);
  assert.deepEqual(stayDetailsParams(welcome.params), ["Riya"]);
});

test("the inbox copy reads the v2 body with its values", () => {
  const text = v2Preview("rk_deposit_due_v2", ["Riya", "+91 78726 85558"]);
  assert.match(text ?? "", /^Hello Riya, to complete your check-in[\s\S]*open \*Check in\*/);
  assert.match(text ?? "", /caretaker is on \+91 78726 85558/);
  assert.doesNotMatch(text ?? "", /photo ID/);
  assert.equal(v2Preview("rk_checkin_welcome", ["Riya"]), null);
  assert.match(renderTemplatePreview("rk_booking_confirmation_v2", ["Riya", "RK-1"], "c.pdf"), /confirmation \(ref RK-1\)[\s\S]*\[Attachment: c\.pdf\]/);
});

test("no template tells the guest to tap a reply button, and each has a new Meta name", () => {
  for (const [name, body] of Object.entries(V2_BODIES)) {
    assert.doesNotMatch(body, /\btap\b/i, name);
    assert.ok(NO_REPLY_NAMES[name] && NO_REPLY_NAMES[name] !== name, `${name} has a new name`);
  }
  assert.equal(V2_BUTTONS["rk_deposit_due_v2"]?.label, "Check in");
});

test("the first ID request takes the reminder's variables and never says \"still\"", () => {
  assert.equal(variableCount(ID_REQUEST_BODY), buildTemplate("verification_reminder", booking).params.length);
  assert.doesNotMatch(ID_REQUEST_BODY, /still|deposit|\btap\b/i);
  assert.match(renderTemplatePreview(ID_REQUEST_TEMPLATE, ["Riya", "24 Dec 2026"]), /^Hello Riya, please add a photo ID/);
});
