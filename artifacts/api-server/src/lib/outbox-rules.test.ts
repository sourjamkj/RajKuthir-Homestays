import { test } from "node:test";
import assert from "node:assert/strict";
import { autoRetryOn, backoffMs, classifyFailure, failedMessageAlert, isTransientDeliveryFailure, MAX_AUTO_ATTEMPTS, outboxButtons, previewWith, retryWhenFixed, sendOrder, validateParams, validateReschedule } from "./outbox-rules.ts";

const fail = (code: number | undefined, extra: object = {}) => ({ error: "x", retryable: false, code, ...extra });

test("backoff doubles from 1 minute and caps at 32", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 9].map((n) => backoffMs(n) / 60_000), [1, 2, 4, 8, 16, 32, 32, 32]);
});

test("rate limits and server errors retry with backoff, then stop", () => {
  for (const code of [130429, 131056, 131000, 2]) {
    assert.equal(classifyFailure(fail(code), 0).kind, "retry");
  }
  assert.equal(classifyFailure({ error: "HTTP 503", retryable: true }, 2).kind, "retry");
  assert.equal(classifyFailure({ error: "HTTP 503", retryable: true }, MAX_AUTO_ATTEMPTS - 1).kind, "stop");
});

test("a timeout or missing id is never resent", () => {
  const a = classifyFailure({ error: "timeout", retryable: true, unknownOutcome: true }, 0);
  assert.equal(a.kind, "unknown");
  assert.match(a.why, /Check the chat/);
});

test("template and account problems open a circuit", () => {
  for (const code of [132001, 132015, 132016, 132000]) {
    const a = classifyFailure(fail(code), 0);
    assert.ok(a.kind === "circuit" && a.scope === "kind");
  }
  for (const code of [190, 131031, 131005]) {
    const a = classifyFailure(fail(code), 0);
    assert.ok(a.kind === "circuit" && a.scope === "global");
  }
});

test("an unreachable guest is final and says so", () => {
  for (const code of [131026, 131021]) {
    const a = classifyFailure(fail(code), 0);
    assert.ok(a.kind === "stop" && /unreachable/.test(a.why));
  }
});

test("131049 retries once, a day later", () => {
  const first = classifyFailure(fail(131049), 0);
  assert.ok(first.kind === "retry" && first.delayMs === 24 * 60 * 60_000);
  assert.equal(classifyFailure(fail(131049), 1).kind, "stop");
});

test("an unknown 4xx is final", () => {
  assert.equal(classifyFailure(fail(131008), 0).kind, "stop");
  assert.equal(classifyFailure({ error: "bad", retryable: false }, 0).kind, "stop");
});

test("auto retry is off unless WHATSAPP_AUTO_RETRY=on", () => {
  assert.equal(autoRetryOn({}), false);
  assert.equal(autoRetryOn({ WHATSAPP_AUTO_RETRY: "on" }), true);
  assert.equal(autoRetryOn({ WHATSAPP_AUTO_RETRY: "true" }), false);
});

test("alert buttons fit Telegram's 64-byte limit and offer only safe actions", () => {
  const id = "11111111-2222-3333-4444-555555555555";
  for (const flag of [false, true]) {
    for (const [, data] of outboxButtons(id, flag).flat()) assert.ok(Buffer.byteLength(data) <= 64, data);
  }
  assert.deepEqual(outboxButtons(id, true).flat().map(([, d]) => d), [`wm:r:${id}`]); // delivered-failed: retry only
  assert.equal(outboxButtons(id, false).flat().length, 3);
});

test("a reschedule must be in the future and not after check-out", () => {
  const now = new Date("2026-12-13T10:00:00Z");
  assert.equal(validateReschedule("nonsense", now, null).ok, false);
  assert.equal(validateReschedule("2026-12-13T10:00:30Z", now, null).ok, false);
  assert.equal(validateReschedule("2026-12-14T09:00:00Z", now, "2026-12-15").ok, true);
  assert.equal(validateReschedule("2026-12-16T09:00:00Z", now, "2026-12-15").ok, false);
});

test("edited variables keep their count, take no links or line breaks", () => {
  const cur = ["Asha", "14 Dec"];
  assert.equal(validateParams(["Asha", "15 Dec"], cur).ok, true);
  assert.equal(validateParams(["Asha"], cur).ok, false);
  assert.equal(validateParams(["Asha", "see https://x.co"], cur).ok, false);
  assert.equal(validateParams(["Asha", "a\nb"], cur).ok, false);
  assert.equal(validateParams(["Asha", " "], cur).ok, false);
  assert.equal(previewWith("Hi Asha, arriving 14 Dec", cur, ["Asha", "15 Dec"]), "Hi Asha, arriving 15 Dec");
});

test("a delivery failure is resent once only for passing Meta errors", () => {
  assert.equal(isTransientDeliveryFailure("131000"), true);
  assert.equal(isTransientDeliveryFailure("130429"), true);
  assert.equal(isTransientDeliveryFailure("131026"), false, "not on WhatsApp: resending cannot help");
  assert.equal(isTransientDeliveryFailure("132000"), false, "template problem");
  assert.equal(isTransientDeliveryFailure(undefined), false);
  assert.equal(isTransientDeliveryFailure("abc"), false);
});

test("a PDF refused for a missing detail goes again once the detail is filled in", () => {
  assert.equal(retryWhenFixed("Not sent: Add the total for the stay first (Edit details → Total).", null), true);
  assert.equal(retryWhenFixed("Not sent: Add the total for the stay first (Edit details → Total).", "Add the total for the stay first."), false);
  assert.equal(retryWhenFixed("Template problem at Meta", null), false);
  assert.equal(retryWhenFixed(null, null), false);
});

test("a failed-message alert names the guest, the booking and what to fix", () => {
  const alert = failedMessageAlert({
    label: "Confirmation PDF",
    phone: "919000000000",
    guestName: "Asha Rao",
    reference: "RK-26DEC-AB12C",
    error: "Not sent: Add the total for the stay first (Edit details → Total).",
  });
  assert.equal(alert.title, "🔴 Confirmation PDF to Asha Rao did not go out");
  assert.equal(alert.body, "Asha Rao (RK-26DEC-AB12C): Add the total for the stay first (Edit details → Total). Fill that in and it goes by itself.");
  assert.equal(failedMessageAlert({ label: "ID reminder", phone: "919000000000", guestName: null, reference: null, error: null }).title, "🔴 ID reminder to +919000000000 did not go out");
});

test("a stay's first messages go before an ID request queued days earlier", () => {
  const at = (iso: string) => new Date(iso);
  const order = sendOrder([
    { kind: "verification_reminder", sendAfter: at("2026-12-16T18:00:00Z") },
    { kind: "booking_confirmed", sendAfter: at("2026-12-22T05:29:00Z") },
    { kind: "checkout_today", sendAfter: at("2026-12-22T04:30:00Z") },
    { kind: "booking_received", sendAfter: at("2026-12-22T05:29:00Z") },
  ]).map((m) => m.kind);
  assert.deepEqual(order, ["booking_received", "booking_confirmed", "verification_reminder", "checkout_today"]);
});
