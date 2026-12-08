import test from "node:test";
import assert from "node:assert/strict";
import { staffRoleOf, staffSendText } from "./staff-wa-rules.ts";

const contacts = [{ role: "caretaker" as const, phone: "919900000001" }, { role: "management" as const, phone: "919900000002" }];

test("staffRoleOf matches by last 10 digits and ignores guests", () => {
  assert.equal(staffRoleOf("+91 99000 00001", contacts), "caretaker");
  assert.equal(staffRoleOf("919900000002", contacts), "management");
  assert.equal(staffRoleOf("919811111111", contacts), null);
  assert.equal(staffRoleOf("123", contacts), null);
});

test("staffSendText lists the params, or names the template", () => {
  assert.equal(staffSendText("t", ["a", "b"], "Note"), "Note\na\nb");
  assert.equal(staffSendText("t", []), "[template t]");
});
