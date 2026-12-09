import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collabAskInsights, initialNegotiation, negotiateStep } from "./collab-negotiation-rules.ts";
import type { IgEvent } from "./ig-rules.ts";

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

  it("jumps from asking_handle to negotiating when handle and insights arrive together", () => {
    const entry = initialNegotiation("12345", "instagram");
    const res = negotiateStep(entry, [baseEvent("Hi I am @creator_one")], {
      summary: "45K followers, 12K avg views",
      handle: "@creator_one",
      followers: 45000,
      avgViews: 12000,
      contentTheme: "travel",
      mentionsStay: true,
    });
    assert.equal(res.next.state, "negotiating");
    assert.equal(res.submitProposal, false);
    assert.ok(res.reply?.includes("@creator_one"));
    assert.ok(res.reply?.includes("check-in"));
  });

  it("asks for handle when asking_insights receives mediaAnalysis without handle", () => {
    const entry = initialNegotiation("12345", "instagram");
    entry.state = "asking_insights";
    const res = negotiateStep(entry, [baseEvent("image")], {
      summary: "30K reach in last 30 days",
      handle: null,
      followers: 22000,
      avgViews: 5000,
      contentTheme: "lifestyle",
      mentionsStay: false,
    });
    assert.equal(res.next.state, "asking_handle");
    assert.equal(res.next.followers, 22000);
    assert.ok(res.reply?.includes("@handle"));
  });

  it("submits proposal AND returns non-empty awaiting-owner reply in negotiating", () => {
    const entry = initialNegotiation("12345", "instagram");
    entry.state = "negotiating";
    entry.creatorHandle = "@creator_one";
    entry.insightsSummary = "45K followers";
    const res = negotiateStep(entry, [baseEvent("Jan 10 to Jan 12, 2 guests")], null);
    assert.equal(res.next.state, "proposed");
    assert.equal(res.submitProposal, true);
    assert.ok(res.reply && res.reply.includes("Sourja"));
  });
});
