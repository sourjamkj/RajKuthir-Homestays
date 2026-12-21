import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HERMES_ERROR_HANDOFF_TEXT } from "./ai-retry-rules.ts";
import { holdingReplyOn, isWhatsappPaymentError, replyAfter, unansweredDedupeKey, unansweredTitle, watchdogStep, WATCHDOG_AFTER_MS } from "./reply-watchdog-rules.ts";

const now = new Date("2026-12-21T15:10:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);

describe("reply watchdog", () => {
  it("tells a real answer from the hand-off line and from templates", () => {
    assert.equal(replyAfter([]), "none");
    assert.equal(replyAfter([{ msgType: "text", text: HERMES_ERROR_HANDOFF_TEXT }]), "handoff");
    assert.equal(replyAfter([{ msgType: "template", text: "ID reminder" }]), "handoff");
    assert.equal(replyAfter([{ msgType: "text", text: "Two nights are Rs 7,000." }]), "answered");
  });

  it("waits two minutes, then alerts, holds once and retries on WhatsApp", () => {
    const base = { channel: "whatsapp" as const, now, holdingOn: true };
    assert.equal(watchdogStep({ ...base, lastInboundAt: ago(WATCHDOG_AFTER_MS - 1000), after: "none" }), null);
    assert.deepEqual(watchdogStep({ ...base, lastInboundAt: ago(5 * 60_000), after: "none" }), { alert: true, holding: true, retry: true });
    // Hermes already sent the polite line: no second holding message.
    assert.deepEqual(watchdogStep({ ...base, lastInboundAt: ago(5 * 60_000), after: "handoff" }), { alert: true, holding: false, retry: true });
    assert.equal(watchdogStep({ ...base, lastInboundAt: ago(5 * 60_000), after: "answered" }), null);
    assert.equal(watchdogStep({ ...base, lastInboundAt: ago(25 * 3600_000), after: "none" }), null);
    assert.deepEqual(watchdogStep({ ...base, lastInboundAt: ago(3 * 3600_000), after: "none" }), { alert: true, holding: false, retry: true });
    assert.deepEqual(watchdogStep({ ...base, holdingOn: false, lastInboundAt: ago(5 * 60_000), after: "none" }), { alert: true, holding: false, retry: true });
  });

  it("does exactly the same on Instagram (one brain)", () => {
    for (const after of ["none", "handoff", "answered"] as const) {
      for (const age of [60_000, 5 * 60_000, 3 * 3600_000, 25 * 3600_000]) {
        const input = { now, holdingOn: true, lastInboundAt: ago(age), after };
        assert.deepEqual(watchdogStep({ ...input, channel: "instagram" }), watchdogStep({ ...input, channel: "whatsapp" }), `${after} ${age}`);
      }
    }
    assert.deepEqual(watchdogStep({ channel: "instagram", now, holdingOn: true, lastInboundAt: ago(5 * 60_000), after: "none" }), { alert: true, holding: true, retry: true });
  });

  it("spots Meta's payment refusal", () => {
    assert.equal(isWhatsappPaymentError("failed", "131042"), true);
    assert.equal(isWhatsappPaymentError("failed", "131047"), false);
    assert.equal(isWhatsappPaymentError("delivered", "131042"), false);
  });

  it("is on unless switched off, and alerts once per message", () => {
    assert.equal(holdingReplyOn({}), true);
    assert.equal(holdingReplyOn({ REPLY_WATCHDOG_HOLDING: "off" }), false);
    assert.equal(unansweredDedupeKey("whatsapp", "wamid.1"), "no-reply:whatsapp:wamid.1");
    assert.match(unansweredTitle("whatsapp", 3.4, true), /^🔴 Guest unanswered on WhatsApp for 3 min \(holding reply sent\)$/);
  });
});
