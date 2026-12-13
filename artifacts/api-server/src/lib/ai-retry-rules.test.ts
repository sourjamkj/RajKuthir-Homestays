import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aiRetryDedupeKey,
  allowAiForward,
  buildWaReplayWebhookBody,
  HERMES_ERROR_HANDOFF_TEXT,
  isSubstantiveOutboundReply,
  INFLIGHT_TIMEOUT_MS,
  MAX_ATTEMPTS,
  MAX_RETRY_AGE_MS,
  nextRetryDelayMs,
  replayDelayMs,
  retryDropReason,
} from "./ai-retry-rules.ts";

describe("nextRetryDelayMs", () => {
  it("grows from 30s and caps at 30m", () => {
    assert.equal(nextRetryDelayMs(0), 30_000);
    assert.equal(nextRetryDelayMs(1), 60_000);
    assert.equal(nextRetryDelayMs(2), 120_000);
    assert.equal(nextRetryDelayMs(6), 30 * 60_000);
    assert.equal(nextRetryDelayMs(99), 30 * 60_000);
  });
});

describe("isSubstantiveOutboundReply", () => {
  it("treats the Hermes error fallback as non-substantive so retries still run", () => {
    assert.equal(isSubstantiveOutboundReply(HERMES_ERROR_HANDOFF_TEXT), false);
    assert.equal(isSubstantiveOutboundReply(""), false);
    assert.equal(isSubstantiveOutboundReply(null), false);
    assert.equal(isSubstantiveOutboundReply("Yes, 15-17 Dec is available for ₹6,000."), true);
  });
});

describe("retryDropReason", () => {
  const now = new Date("2026-12-11T10:00:00.000Z");

  it("drops when human took over, already replied, or 24h window expired", () => {
    assert.equal(
      retryDropReason({
        conversationState: "human",
        hasSubstantiveReplyAfter: false,
        lastInboundAt: new Date(now.getTime() - 60_000),
        createdAt: new Date(now.getTime() - 60_000),
        now,
      }),
      "human_owned",
    );
    assert.equal(
      retryDropReason({
        conversationState: "bot",
        hasSubstantiveReplyAfter: true,
        lastInboundAt: new Date(now.getTime() - 60_000),
        createdAt: new Date(now.getTime() - 60_000),
        now,
      }),
      "already_replied",
    );
    assert.equal(
      retryDropReason({
        conversationState: "bot",
        hasSubstantiveReplyAfter: false,
        lastInboundAt: new Date(now.getTime() - MAX_RETRY_AGE_MS),
        createdAt: new Date(now.getTime() - 60_000),
        now,
      }),
      "window_expired",
    );
    assert.equal(
      retryDropReason({
        conversationState: "bot",
        hasSubstantiveReplyAfter: false,
        lastInboundAt: new Date(now.getTime() - 5 * 60_000),
        createdAt: new Date(now.getTime() - 5 * 60_000),
        now,
      }),
      null,
    );
  });
});

describe("buildWaReplayWebhookBody & dedupe", () => {
  it("builds a Meta-compatible envelope and stable dedupe keys", () => {
    assert.equal(aiRetryDedupeKey("ig_reply", "12345"), "ig_reply:12345");
    const env = buildWaReplayWebhookBody({
      phoneNumberId: "111",
      phone: "919876543210",
      waId: "wamid.abc",
      timestampSec: 1700000000,
      bodyText: "hello",
    });
    const entry = (env["entry"] as Array<Record<string, unknown>>)[0]!;
    const change = (entry["changes"] as Array<Record<string, unknown>>)[0]!;
    const value = change["value"] as Record<string, unknown>;
    const msg = (value["messages"] as Array<Record<string, unknown>>)[0]!;
    assert.equal(msg["id"], "wamid.abc");
    assert.equal(msg["from"], "919876543210");
  });
});

describe("retry caps", () => {
  it("drops an item after MAX_ATTEMPTS and spaces replays out", () => {
    const base = { conversationState: null, hasSubstantiveReplyAfter: false, lastInboundAt: null, createdAt: new Date() };
    assert.equal(retryDropReason({ ...base, attempts: MAX_ATTEMPTS }), "too_many_attempts");
    assert.equal(retryDropReason({ ...base, attempts: MAX_ATTEMPTS - 1 }), null);
    assert.equal(replayDelayMs(1), INFLIGHT_TIMEOUT_MS);
    assert.equal(replayDelayMs(6), 30 * 60_000);
  });
});

describe("allowAiForward", () => {
  it("allows 30 messages an hour per phone, then stops until the hour passes", () => {
    const t = 1_000_000;
    for (let i = 0; i < 30; i++) assert.equal(allowAiForward("p1", t + i), true);
    assert.equal(allowAiForward("p1", t + 100), false);
    assert.equal(allowAiForward("p2", t + 100), true);
    assert.equal(allowAiForward("p1", t + 61 * 60_000), true);
  });
});
