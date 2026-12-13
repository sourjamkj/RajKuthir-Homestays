import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  collabAskHandle,
  collabAskInsights,
  collabAwaitingOwner,
  collabHandOff,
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

  it("sends the creator to the owner once handle and insights are both present (no dates asked)", () => {
    const entry = initialCollabEntry("12345", "instagram");
    entry.state = "asking_insights";
    entry.creatorHandle = "@creator_one";
    entry.insightsSummary = "45K followers";
    const res = collabNegotiateStep(entry, [baseEvent("Hi")], {
      summary: "45K followers, 12K avg views",
      handle: "@creator_one",
      followers: 45000,
      avgViews: 12000,
      contentTheme: "travel",
      mentionsStay: true,
    });
    assert.equal(res.submitProposal, true);
    assert.equal(res.reply, null);
    assert.equal(res.next.creatorHandle, "@creator_one");
    assert.equal(res.next.followers, 45000);
  });

  it("submits to the owner when the media analysis brings the handle with the insights", () => {
    const entry = initialCollabEntry("12345", "instagram");
    entry.state = "asking_handle";
    entry.insightsSummary = "45K followers";
    const res = collabNegotiateStep(entry, [baseEvent("Hi")], {
      summary: "45K followers, 12K avg views",
      handle: "@creator_one",
      followers: 45000,
      avgViews: 12000,
      contentTheme: "travel",
      mentionsStay: true,
    });
    assert.equal(res.submitProposal, true);
    assert.equal(res.reply, null);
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

  it("sends legacy mid-negotiation chats straight to the owner", () => {
    for (const state of ["negotiating_dates", "negotiating_rate"] as const) {
      const entry = initialCollabEntry("12345", "instagram");
      entry.state = state;
      entry.creatorHandle = "@creator_one";
      entry.insightsSummary = "45K followers";
      const res = collabNegotiateStep(entry, [baseEvent("12 to 14 Jan, 2 people")], null);
      assert.equal(res.submitProposal, true, state);
      assert.equal(res.reply, null, state);
    }
  });

  it("asks for insights when only the handle arrives in text", () => {
    const entry = initialCollabEntry("12345", "instagram");
    const res = collabNegotiateStep(entry, [baseEvent("my handle is @travel_with_rk")], null);
    assert.equal(res.submitProposal, false);
    assert.equal(res.next.state, "asking_insights");
    assert.ok(res.reply?.includes("Insights"));
  });

  it("never asks a creator about dates, budgets, discounts or prices", () => {
    const leaks = /\b(dates?|budget|discount|rates?|price|per night|percentage|hold)\b|₹|total|advance/i;
    const replies = [
      collabAskHandle("instagram"),
      collabAskHandle("whatsapp"),
      collabAskInsights("@creator_one"),
      collabAwaitingOwner("@creator_one"),
      collabHandOff("@creator_one"),
    ];
    const entry = initialCollabEntry("12345", "instagram");
    for (const state of ["asking_handle", "asking_insights", "negotiating_dates", "negotiating_rate"] as const) {
      for (const text of ["Hi, collab?", "@creator_one", "45K followers 12K avg views", "15 Dec to 17 Dec"]) {
        const r = collabNegotiateStep({ ...entry, state }, [baseEvent(text)], null).reply;
        if (r) replies.push(r);
      }
    }
    for (const r of replies) assert.ok(!leaks.test(r), r);
  });

  it("owner hand-over lines read cleanly without a handle", () => {
    assert.ok(collabAwaitingOwner("").startsWith("Thanks. "));
    assert.ok(collabHandOff("").startsWith("Thanks. "));
  });
});
