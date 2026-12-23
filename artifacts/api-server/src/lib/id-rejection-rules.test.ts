import { test } from "node:test";
import assert from "node:assert/strict";

import { idRejectedParams, idRejectedTemplateName, idRejectedText, rejectionSendAt, whatGuestGot, type ReminderRow } from "./id-rejection-rules.ts";

const at = (iso: string) => new Date(iso);
const now = at("2026-12-23T17:20:00Z");
const blurred = { slot: 2, name: "Rahul Sen", reason: "The back is blurred or too dark to read." };

test("the first rejection goes at once; more on the upload page wait and go as one, in the chat almost at once", () => {
  assert.equal(rejectionSendAt(null, "page", now).getTime(), now.getTime());
  const last = at("2026-12-23T17:16:00Z");
  assert.equal(rejectionSendAt(last, "page", now).toISOString(), "2026-12-23T17:26:00.000Z");
  assert.equal(rejectionSendAt(last, "email", now).toISOString(), "2026-12-23T17:26:00.000Z");
  assert.equal(rejectionSendAt(last, "chat", now).getTime(), now.getTime());
  assert.equal(rejectionSendAt(at("2026-12-23T17:00:00Z"), "page", now).getTime(), now.getTime());
});

test("the message names the guest and the reason, and who is still missing", () => {
  const text = idRejectedText({ firstName: "Asha", arrive: "26 Dec 2026", rejected: [blurred], missing: 0 });
  assert.match(text, /^Hello Asha, we checked the IDs for your stay on 26 Dec 2026, and one needs a new photo:/);
  assert.match(text, /• \*Guest 2 \(Rahul Sen\):\* The back is blurred or too dark to read\./);
  assert.match(text, /Only this ID is needed again\./);
  const short = idRejectedText({ firstName: "Asha", arrive: "26 Dec 2026", rejected: [blurred], missing: 2 });
  assert.match(short, /still need an ID for 2 more guests\./);
  assert.doesNotMatch(short, /Only this ID/);
});

test("eight long reasons still fit WhatsApp's 1,024 characters, and template values stay on one line", () => {
  const rejected = Array.from({ length: 8 }, (_, i) => ({ slot: i + 1, name: "A very long guest name that goes on and on", reason: "Part of the front is cut off;\nall four corners must be visible. ".repeat(8) }));
  assert.ok(idRejectedText({ firstName: "Asha", arrive: "26 Dec 2026", rejected, missing: 1 }).length <= 1024);
  const params = idRejectedParams({ firstName: "Asha", arrive: "26 Dec 2026", rejected });
  assert.ok(params.join("").length <= 700);
  assert.doesNotMatch(params[2]!, /[\n\t]| {4}/);
});

test("the reason template is used only once the owner names it", () => {
  assert.equal(idRejectedTemplateName({}), null);
  assert.equal(idRejectedTemplateName({ WHATSAPP_ID_REJECTED_TEMPLATE: " rk_id_rejected " }), "rk_id_rejected");
});

test("the owner's alert states what the guest really got", () => {
  const since = now;
  const row = (over: Partial<ReminderRow>): ReminderRow => ({ status: "pending", sentAt: at("2026-12-23T15:59:00Z"), sendAfter: now, toPhone: "919999900001", error: null, ...over });
  const line = (r: ReminderRow | null, over: Partial<Parameters<typeof whatGuestGot>[0]> = {}) =>
    whatGuestGot({ row: r, since, now, via: "page", rejected: true, reasonSent: true, ...over });
  const sent = row({ sentAt: at("2026-12-23T17:20:02Z"), sendAfter: at("2026-12-24T09:30:00Z") });
  assert.equal(line(sent), "The guest got the reason and the upload link on WhatsApp.");
  assert.match(line(sent, { reasonSent: false }), /without the reason/);
  assert.match(line(row({ sendAfter: at("2026-12-23T17:26:00Z") })), /next WhatsApp goes after 23 Dec, 10:56 pm if it still isn't fixed\. The upload page shows them the reason\./i);
  assert.match(line(row({ status: "failed", error: "Number not on WhatsApp" })), /^WhatsApp did not go: Number not on WhatsApp\. The upload page shows/);
  assert.doesNotMatch(line(row({ status: "failed", error: "x" }), { via: "chat" }), /upload page/);
  assert.match(line(row({ toPhone: "" })), /no number/);
  assert.match(line(null), /no number/);
  assert.match(line(row({ status: "draft" })), /waits for your Send/);
  assert.match(line(row({})), /waiting in the outbox/);
  assert.match(line(row({ sendAfter: at("2026-12-24T09:30:00Z") }), { rejected: false }), /^The next ID reminder goes 24 Dec, 3:00 pm\.$/i);
});
