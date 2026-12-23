import assert from "node:assert/strict";
import test from "node:test";

import {
  OWNER_EVENTS,
  applySettingsPatch,
  normaliseIndianMobile,
  parseStoredSettings,
  railwayStatus,
  resolveAlertEmail,
  resolveAutoreply,
  resolveAutoSend,
  AUTO_SEND_KINDS,
  resolveCaretakerWhatsapp,
  resolveCollabCeilings,
  resolveHermesAutoConvert,
  resolveHermesCollab,
  resolveHermesCollabOffer,
  resolveWaTakeoverHold,
  resolveHermesNemotron,
  resolveInstagram,
  resolveHermesInstagram,
  resolveHermesInstagramClaudeFailover,
  resolveHermesInstagramShared,
  resolveHermesCaseFile,
  resolveHermesGuestThreads,
  resolveHermesGeminiFirst,
  resolveManualUpi,
  resolveOwnerWhatsapp,
  resolveWhatsappMode,
  settingsView,
  onlineRecentlyFailed,
  showManualUpi,
  whatsappReadiness,
} from "./owner-settings-rules.ts";
import { hermesNvidiaKey, recordNvidiaKeyReport } from "./owner-settings-state.ts";

const API_ON = {
  WHATSAPP_ENABLED: "true",
  WHATSAPP_PHONE_NUMBER_ID: "123",
  WHATSAPP_ACCESS_TOKEN: "secret-token",
};

test("nothing saved: every value is what the server used before (Railway, then default)", () => {
  assert.deepEqual(resolveAlertEmail({}, {}), { value: null, source: "default" });
  assert.deepEqual(resolveAlertEmail({}, { OWNER_ALERT_EMAIL: "a@b.in" }), { value: "a@b.in", source: "railway" });
  assert.deepEqual(resolveOwnerWhatsapp({}, {}), { value: "+91 62903 99165", source: "default" });
  assert.deepEqual(resolveCaretakerWhatsapp({}, { CARETAKER_WHATSAPP: "+91 70000 00000" }), { value: "+91 70000 00000", source: "railway" });
  assert.deepEqual(resolveAutoreply({}, {}), { value: false, source: "default" });
  assert.deepEqual(resolveAutoreply({}, { WHATSAPP_AUTOREPLY_ENABLED: "true" }), { value: true, source: "railway" });
});

test("a saved value wins over Railway", () => {
  const stored = { alertEmail: "me@x.in", ownerWhatsapp: "+91 98300 12345", whatsappAutoreply: false };
  assert.equal(resolveAlertEmail(stored, { OWNER_ALERT_EMAIL: "old@x.in" }).value, "me@x.in");
  assert.equal(resolveOwnerWhatsapp(stored, { OWNER_WHATSAPP_NUMBER: "+91 70000 00000" }).source, "console");
  assert.deepEqual(resolveAutoreply(stored, { WHATSAPP_AUTOREPLY_ENABLED: "true" }), { value: false, source: "console" });
});

test("WhatsApp mode: unset keeps today's behaviour, so deploying never starts or stops a message", () => {
  assert.deepEqual(resolveWhatsappMode({}, {}), { value: "manual", source: "default" });
  assert.deepEqual(resolveWhatsappMode({}, API_ON), { value: "api", source: "default" });
  assert.deepEqual(resolveWhatsappMode({ whatsappMode: "manual" }, API_ON), { value: "manual", source: "console" });
});

test("Business API readiness lists exactly what is missing; the template is a warning, not a blocker", () => {
  const none = whatsappReadiness({});
  assert.equal(none.ready, false);
  assert.equal(none.missing.length, 3);
  const on = whatsappReadiness(API_ON);
  assert.equal(on.ready, true);
  assert.equal(on.warnings.length, 1);
  assert.equal(whatsappReadiness({ ...API_ON, WHATSAPP_CONFIRMATION_TEMPLATE: "booking_confirmed" }).warnings.length, 0);
  assert.equal(whatsappReadiness({ ...API_ON, WHATSAPP_ENABLED: "yes" }).ready, false, "the same 'true' the client checks");
});

test("switching to the Business API is refused until it is ready", () => {
  const refused = applySettingsPatch({}, { whatsappMode: "api" }, {});
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.status, 409);
  const ok = applySettingsPatch({}, { whatsappMode: "api" }, API_ON);
  assert.ok(ok.ok && ok.next.whatsappMode === "api" && ok.sensitive);
  const back = applySettingsPatch({ whatsappMode: "api" }, { whatsappMode: "manual" }, {});
  assert.ok(back.ok && back.next.whatsappMode === "manual", "manual is always allowed");
});

test("emails and Indian mobiles are validated and normalised", () => {
  assert.equal(normaliseIndianMobile("9830012345"), "+91 98300 12345");
  assert.equal(normaliseIndianMobile("+91-98300-12345"), "+91 98300 12345");
  assert.equal(normaliseIndianMobile("09830012345"), "+91 98300 12345");
  assert.equal(normaliseIndianMobile("5830012345"), null);
  assert.equal(normaliseIndianMobile("12345"), null);

  const good = applySettingsPatch({}, { alertEmail: " Owner@Example.IN ", caretakerWhatsapp: "78726 85558" }, {});
  assert.ok(good.ok);
  assert.equal(good.ok && good.next.alertEmail, "owner@example.in");
  assert.equal(good.ok && good.next.caretakerWhatsapp, "+91 78726 85558");
  assert.deepEqual(good.ok && good.changed.sort(), ["alertEmail", "caretakerWhatsapp"]);

  for (const body of [{ alertEmail: "not-an-email" }, { ownerWhatsapp: "12345" }, { whatsappAutoreply: "yes" }, { whatsappMode: "auto" }]) {
    const r = applySettingsPatch({}, body, {});
    assert.ok(!r.ok && r.status === 400, JSON.stringify(body));
  }
});

test("null or empty clears a field back to Railway; unknown fields are refused", () => {
  const cleared = applySettingsPatch({ alertEmail: "me@x.in" }, { alertEmail: "" }, {});
  assert.ok(cleared.ok && cleared.next.alertEmail === null && cleared.sensitive);
  const unknown = applySettingsPatch({}, { upiId: "thief@ybl" }, {});
  assert.ok(!unknown.ok && /Unknown setting: upiId/.test(unknown.error), "the UPI ID can never be changed from the console");
  assert.ok(!applySettingsPatch({}, [], {}).ok);
});

test("only contacts and WhatsApp mode need a fresh confirmation; switches and alerts do not", () => {
  const plain = applySettingsPatch({}, { whatsappAutoreply: true, pushEvents: { enquiry: false } }, {});
  assert.ok(plain.ok && !plain.sensitive);
  assert.deepEqual(plain.ok && plain.next.pushEvents, { enquiry: false });
  const merged = applySettingsPatch({ pushEvents: { enquiry: false } }, { pushEvents: { ota_booking: false } }, {});
  assert.deepEqual(merged.ok && merged.next.pushEvents, { enquiry: false, ota_booking: false });
  assert.ok(!applySettingsPatch({}, { pushEvents: { nope: true } }, {}).ok);
  const sameValue = applySettingsPatch({ whatsappAutoreply: true }, { whatsappAutoreply: true }, {});
  assert.ok(sameValue.ok && sameValue.changed.length === 0, "saving the same value changes nothing");
  assert.ok(applySettingsPatch({}, { confirmPassword: "x", whatsappAutoreply: true }, {}).ok, "the password is not a setting");
});

test("a damaged or old stored document never breaks the server", () => {
  assert.deepEqual(parseStoredSettings(null), {});
  assert.deepEqual(parseStoredSettings("{oops"), {});
  assert.deepEqual(parseStoredSettings('"text"'), {});
  const parsed = parseStoredSettings(JSON.stringify({ alertEmail: "bad", ownerWhatsapp: "9830012345", whatsappMode: "x", pushEvents: { enquiry: false, nope: true } }));
  assert.deepEqual(parsed, { ownerWhatsapp: "+91 98300 12345", pushEvents: { enquiry: false } });
});

test("Settings shows whether each Railway secret is set, and never its value", () => {
  const env = { ...API_ON, RAJ_KUTHIR_UPI_ID: "9674138627-2@ybl", RAJ_KUTHIR_SESSION_SECRET: "very-secret" };
  const rows = railwayStatus(env);
  const token = rows.find((r) => r.name === "WHATSAPP_ACCESS_TOKEN")!;
  assert.deepEqual([token.set, token.value], [true, null]);
  assert.equal(rows.find((r) => r.name === "RAJ_KUTHIR_UPI_ID")!.value, "9674138627-2@ybl");
  assert.equal(rows.find((r) => r.name === "WHATSAPP_CARETAKER_TEMPLATE")!.set, false);
  const view = JSON.stringify(settingsView({}, env));
  assert.ok(!view.includes("secret-token") && !view.includes("very-secret"));
  assert.equal(Object.keys(settingsView({}, {}).alerts.push).length, OWNER_EVENTS.length);
});

test("auto-send: per message kind, falls back to the old Railway switch, sensitive to change", () => {
  assert.deepEqual(resolveAutoSend({}, {}), { value: [], source: "default" });
  assert.deepEqual(resolveAutoSend({}, { WHATSAPP_REQUIRE_APPROVAL: "false" }).value, ["booking_confirmed", "checkin_reminder", "checkout_today"]);
  assert.deepEqual(resolveAutoSend({ whatsappAutoSend: [], whatsappAutoSendKnown: [...AUTO_SEND_KINDS] }, { WHATSAPP_REQUIRE_APPROVAL: "false" }), { value: [], source: "console" }, "the console wins, even when empty");

  const on = applySettingsPatch({}, { whatsappAutoSend: ["checkout_today", "checkin_reminder"] }, {});
  assert.ok(on.ok && on.sensitive);
  assert.deepEqual(on.ok && on.next.whatsappAutoSend, ["checkin_reminder", "checkout_today"], "kept in a fixed order");
  for (const bad of [["marketing"], "checkin_reminder", [1]]) {
    assert.equal(applySettingsPatch({}, { whatsappAutoSend: bad }, {}).ok, false, JSON.stringify(bad));
  }
  const cleared = applySettingsPatch({ whatsappAutoSend: ["booking_confirmed"] }, { whatsappAutoSend: null }, {});
  assert.ok(cleared.ok && cleared.next.whatsappAutoSend === null);

  assert.deepEqual(parseStoredSettings(JSON.stringify({ whatsappAutoSend: ["checkin_reminder"] })).whatsappAutoSend, ["checkin_reminder"]);
  assert.equal(parseStoredSettings(JSON.stringify({ whatsappAutoSend: ["marketing"] })).whatsappAutoSend, undefined);

  // A kind added after the owner last saved starts ticked; one he saw and left unticked stays off.
  assert.deepEqual(resolveAutoSend({ whatsappAutoSend: ["checkin_reminder"] }, {}).value, ["checkin_reminder", "booking_received", "checkin_deposit", "deposit_refunded", "balance_due", "collab_welcome", "collab_cafe_dinner", "collab_deliverables"]);
  assert.deepEqual(resolveAutoSend({ whatsappAutoSend: ["checkin_reminder"], whatsappAutoSendKnown: [...AUTO_SEND_KINDS] }, {}).value, ["checkin_reminder"]);
  assert.deepEqual(on.ok && on.next.whatsappAutoSendKnown, [...AUTO_SEND_KINDS]);

  const view = settingsView({ whatsappAutoSend: ["checkin_reminder"] }, {});
  assert.equal(view.whatsapp.requireApproval, false);
  assert.equal(view.whatsapp.autoSendOptions.length, 15);
  assert.ok(!resolveAutoSend({}, { WHATSAPP_REQUIRE_APPROVAL: "false" }).value.includes("checkin_welcome"), "the old Railway switch never covers newer kinds");
});

test("manual UPI: hidden by default, shown when switched on, and always shown while online payment is down", () => {
  assert.equal(resolveManualUpi({}).value, false);
  assert.equal(showManualUpi(false, true), false);
  assert.equal(showManualUpi(true, true), true);
  assert.equal(showManualUpi(false, false), true, "business continuity: no online payment, the QR must show");
  const patched = applySettingsPatch({}, { manualUpi: true }, {});
  assert.ok(patched.ok && patched.next.manualUpi === true && patched.sensitive, "changing it needs the password");
  assert.equal(applySettingsPatch({}, { manualUpi: "yes" }, {}).ok, false);
  assert.equal(parseStoredSettings(JSON.stringify({ manualUpi: true })).manualUpi, true);
  assert.equal(settingsView({ manualUpi: true }, {}).payments.manualUpi.value, true);
  const hv = settingsView({}, {}).hermes;
  assert.ok(hv.hold.value && hv.offers.value, "Hermes powers stay on by default");
  const off = applySettingsPatch({}, { hermesHold: false }, {});
  assert.ok(off.ok && off.next.hermesHold === false && off.sensitive, "switching off needs the password");
  assert.equal(settingsView({ hermesHold: false }, {}).hermes.hold.value, false);
  assert.equal(applySettingsPatch({}, { hermesOffers: "no" }, {}).ok, false);
});

test("Nemotron small talk is OFF by default, follows the console, and refuses non-booleans", () => {
  assert.deepEqual(resolveHermesNemotron({}), { value: false, source: "default" });
  assert.equal(settingsView({}, {}).hermes.nemotron.value, false);
  assert.equal(settingsView({ hermesNemotron: true }, {}).hermes.nemotron.value, true);
  assert.equal(parseStoredSettings(JSON.stringify({ hermesNemotron: true })).hermesNemotron, true);
  const on = applySettingsPatch({}, { hermesNemotron: true }, {});
  assert.ok(on.ok && on.next.hermesNemotron === true && on.sensitive, "switching it on needs the password");
  assert.equal(applySettingsPatch({}, { hermesNemotron: "yes" }, {}).ok, false);
  assert.equal(settingsView({}, {}, "missing").hermes.nvidiaKey, "missing");
  assert.equal(settingsView({}, {}).hermes.nvidiaKey, "unknown");
});

test("Instagram alert is OFF by default, follows the console, needs the password, and refuses non-booleans", () => {
  assert.deepEqual(resolveInstagram({}), { value: false, source: "default" });
  assert.equal(settingsView({ instagram: true }, {}).instagram.value, true);
  assert.equal(parseStoredSettings(JSON.stringify({ instagram: true })).instagram, true);
  const on = applySettingsPatch({}, { instagram: true }, {});
  assert.ok(on.ok && on.next.instagram === true && on.sensitive, "switching it on needs the password");
  assert.equal(applySettingsPatch({}, { instagram: "yes" }, {}).ok, false);
});

test("the hermes key report: set within 7 days, missing when false, unknown otherwise", () => {
  const day = 24 * 60 * 60_000;
  assert.equal(hermesNvidiaKey(0), "unknown");
  recordNvidiaKeyReport(true, 0);
  assert.equal(hermesNvidiaKey(6 * day), "set");
  assert.equal(hermesNvidiaKey(8 * day), "unknown");
  recordNvidiaKeyReport(false, 0);
  assert.equal(hermesNvidiaKey(8 * day), "missing");
});

test("a failed online checkout counts as 'online down' for 30 minutes", () => {
  const t = 1_800_000_000_000;
  assert.equal(onlineRecentlyFailed(null, t), false);
  assert.equal(onlineRecentlyFailed(t - 29 * 60_000, t), true);
  assert.equal(onlineRecentlyFailed(t - 31 * 60_000, t), false);
});

test("Hermes on Instagram is OFF by default, needs the password, and refuses non-booleans", () => {
  assert.deepEqual(resolveHermesInstagram({}), { value: false, source: "default" });
  assert.equal(settingsView({ hermesInstagram: true }, {}).hermesInstagram.value, true);
  const on = applySettingsPatch({}, { hermesInstagram: true }, {});
  assert.ok(on.ok && on.next.hermesInstagram === true && on.sensitive);
  assert.equal(applySettingsPatch({}, { hermesInstagram: "yes" }, {}).ok, false);
});

test("Instagram Claude failover is OFF by default, needs the password, and refuses non-booleans", () => {
  assert.deepEqual(resolveHermesInstagramClaudeFailover({}), { value: false, source: "default" });
  assert.equal(settingsView({}, {}).hermesInstagramClaudeFailover.value, false);
  assert.equal(settingsView({ hermesInstagramClaudeFailover: true }, {}).hermesInstagramClaudeFailover.value, true);
  assert.equal(parseStoredSettings(JSON.stringify({ hermesInstagramClaudeFailover: true })).hermesInstagramClaudeFailover, true);
  const on = applySettingsPatch({}, { hermesInstagramClaudeFailover: true }, {});
  assert.ok(on.ok && on.next.hermesInstagramClaudeFailover === true && on.sensitive);
  assert.equal(applySettingsPatch({}, { hermesInstagramClaudeFailover: "yes" }, {}).ok, false);
  // Instagram on the WhatsApp engine starts off and is a password-protected switch.
  assert.deepEqual(resolveHermesInstagramShared({}), { value: false, source: "default" });
  const shared = applySettingsPatch({}, { hermesInstagramShared: true }, {});
  assert.ok(shared.ok && shared.next.hermesInstagramShared === true && shared.sensitive);
  assert.equal(settingsView({ hermesInstagramShared: true }, {}).hermesInstagramShared.value, true);
  // Guest case files for Hermes start off and are a password-protected switch.
  assert.deepEqual(resolveHermesCaseFile({}), { value: false, source: "default" });
  const caseFile = applySettingsPatch({}, { hermesCaseFile: true }, {});
  assert.ok(caseFile.ok && caseFile.next.hermesCaseFile === true && caseFile.sensitive);
  assert.deepEqual(resolveHermesGuestThreads({}), { value: false, source: "default" });
  const threads = applySettingsPatch({}, { hermesGuestThreads: true }, {});
  assert.ok(threads.ok && threads.next.hermesGuestThreads === true && threads.sensitive);
  assert.deepEqual(resolveHermesGeminiFirst({}), { value: false, source: "default" });
  const gem = applySettingsPatch({}, { hermesGeminiFirst: true }, {});
  assert.ok(gem.ok && gem.next.hermesGeminiFirst === true && gem.sensitive);
  assert.equal(applySettingsPatch({}, { hermesGeminiFirst: "yes" }, {}).ok, false);
});

test("hermesAutoConvert, hermesCollab & collabCeilings default safely and validate bounds", () => {
  assert.deepEqual(resolveHermesAutoConvert({}), { value: false, source: "default" });
  assert.deepEqual(resolveHermesCollab({}), { value: false, source: "default" });
  assert.equal(settingsView({}, {}).hermes.autoConvert.value, false);
  assert.equal(settingsView({}, {}).hermes.collab.value, false);
  assert.equal(resolveCollabCeilings({}).value.allowPeak, false);

  const toggle = applySettingsPatch({}, { hermesAutoConvert: true, hermesCollab: true }, {});
  assert.ok(toggle.ok && toggle.sensitive && toggle.next.hermesAutoConvert && toggle.next.hermesCollab);
  assert.equal(applySettingsPatch({}, { hermesAutoConvert: "on" }, {}).ok, false);

  const ceilOk = applySettingsPatch({}, { collabCeilings: { maxPercent: 40, weekdaysOnly: false } }, {});
  assert.ok(ceilOk.ok && ceilOk.sensitive && ceilOk.next.collabCeilings?.maxPercent === 40);
  assert.equal(applySettingsPatch({}, { collabCeilings: { maxPercent: 150 } }, {}).ok, false);
  assert.equal(applySettingsPatch({}, { collabCeilings: { maxFreeNights: 99 } }, {}).ok, false);
});

test("creator hosting offer switch starts off and can be switched", () => {
  assert.deepEqual(resolveHermesCollabOffer({}), { value: false, source: "default" });
  const on = applySettingsPatch({}, { hermesCollabOffer: true }, {});
  assert.equal(on.ok, true);
  if (on.ok) {
    assert.equal(on.next.hermesCollabOffer, true);
    assert.equal(on.sensitive, true);
  }
});

test("WhatsApp takeover hold starts off and can be switched", () => {
  assert.deepEqual(resolveWaTakeoverHold({}), { value: false, source: "default" });
  const on = applySettingsPatch({}, { waTakeoverHold: true }, {});
  assert.equal(on.ok, true);
  if (on.ok) {
    assert.equal(on.next.waTakeoverHold, true);
    assert.equal(on.sensitive, true);
  }
});
