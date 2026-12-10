import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  collabAskHandle,
  collabAskInsights,
  collabNegotiateStep,
  initialCollabEntry,
} from "./collab-negotiation-rules.ts";
import type { IgEvent } from "./ig-rules.ts";
import type { IgMediaAnalysis } from "./ig-multimodal-rules.ts";

const baseEvent = (text: string): IgEvent => ({
  mid: "m_1",
  igsid: "12345",
  direction: "in",
  msgType: "text",
  text,
  timestampMs: 1_700_000_000_000,
});

describe("collab-negotiation-rules", () => {
  it("collabAskInsights formats cleanly when handle is empty", () => {
    const msg = collabAskInsights("");
    assert.ok(!msg.includes("Thanks, ."));
    assert.ok(msg.startsWith("Thanks."));
  });

  it("asks for handle when starting fresh", () => {
    const entry = initialCollabEntry("12345", "instagram");
    const res = collabNegotiateStep(entry, [baseEvent("Hi there")], null);
    assert.equal(res.next.state, "asking_handle");
    assert.ok(res.reply?.includes("Instagram handle"));
  });

  it("moves to asking_insights when handle is provided", () => {
    const entry = initialCollabEntry("12345", "instagram");
    entry.state = "asking_handle";
    entry.creatorHandle = "@creator_one";
    const res = collabNegotiateStep(entry, [baseEvent("Hi there")], null);
    assert.equal(res.next.state, "asking_insights");
    assert.equal(res.next.creatorHandle, "@creator_one");
    assert.ok(res.reply?.includes("Insights"));
  });

  it("submits proposal when handle and insights are both present (asking_handle)", () => {
    const entry = initialCollabEntry("12345", "instagram");
    entry.state = "asking_handle";
    entry.creatorHandle = "@creator_one";
    entry.insightsSummary = "45K followers, 12K avg views";
    const res = collabNegotiateStep(entry, [baseEvent("Hi")], {
      summary: "45K followers, 12K avg views",
      handle: "@creator_one",
      followers: 45000,
      avgViews: 12000,
      contentTheme: "travel",
      mentionsStay: true,
    });
    assert.equal(res.next.state, "awaiting_owner_approval");
    assert.equal(res.submitProposal, true);
    assert.equal(res.reply, null); // No reply to creator - hand off to owner
  });

  it("submits proposal when handle and insights are both present (asking_insights)", () => {
    const entry = initialCollabEntry("12345", "instagram");
    entry.state = "asking_insights";
    entry.creatorHandle = "@creator_one";
    entry.insightsSummary = "45K followers";
    const res = collabNegotiateStep(entry, [baseEvent("Hi")], {
      summary: "30K reach in last 30 days",
      handle: "@creator_one",
      followers: 22000,
      avgViews: 5000,
      contentTheme: "lifestyle",
      mentionsStay: false,
    });
    assert.equal(res.next.state, "awaiting_owner_approval");
    assert.equal(res.submitProposal, true);
    assert.equal(res.reply, null); // Hand off to owner immediately
  });

  it("asks for handle when already asking_insights but only gets insights", () => {
    const entry = initialCollabEntry("12345", "instagram");
    entry.state = "asking_insights";
    entry.insightsSummary = "45K followers";
    const res = collabNegotiateStep(entry, [baseEvent("image")], null);
    assert.equal(res.next.state, "asking_handle");
    assert.ok(res.reply?.includes("@handle"));
  });

  it("returns null reply when already awaiting_owner_approval", () => {
    const entry = initialCollabEntry("12345", "instagram");
    entry.state = "awaiting_owner_approval";
    entry.creatorHandle = "@creator_one";
    const res = collabNegotiateStep(entry, [baseEvent("Hi")], null);
    assert.equal(res.next.state, "awaiting_owner_approval");
    assert.equal(res.reply, null);
    assert.equal(res.submitProposal, false);
  });

  it("collabAskHandle asks for handle and insights", () => {
    const msg = collabAskHandle("instagram");
    assert.ok(msg.includes("Instagram handle"));
    assert.ok(msg.includes("Insights"));
  });

  it("collabAskInsights asks for insights with handle", () => {
    const msg = collabAskInsights("@creator_one");
    assert.ok(msg.includes("@creator_one"));
    assert.ok(msg.includes("Insights"));
  });
});
