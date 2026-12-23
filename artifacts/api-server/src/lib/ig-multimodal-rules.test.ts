import test from "node:test";
import assert from "node:assert/strict";
import {
  buildMultimodalInput,
  contentTheme,
  hasMultimodalMedia,
  extractCreatorHandle,
  looksLikeInsights,
  looksLikeReel,
  mediaUrls,
  parseMediaAnalysis,
  type IgEvent,
  type IgMediaAnalysis,
} from "./ig-multimodal-rules.ts";

const textEvent = (igsid = "1"): IgEvent => ({
  mid: "m1",
  igsid,
  direction: "in",
  msgType: "text",
  text: "Hi, love your place!",
  timestampMs: 1,
});

const reelEvent = (igsid = "1"): IgEvent => ({
  mid: "m2",
  igsid,
  direction: "in",
  msgType: "attachment",
  text: "ig_reel Check out this sunset villa Reel",
  timestampMs: 2,
  mediaUrls: ["https://cdn.invalid/reel.mp4"],
});

const insightsEvent = (igsid = "1"): IgEvent => ({
  mid: "m3",
  igsid,
  direction: "in",
  msgType: "attachment",
  text: "ig_image My Insights screenshot: 50k followers, 5k avg views",
  timestampMs: 3,
  mediaUrls: ["https://cdn.invalid/insights.jpg"],
});

test("hasMultimodalMedia is true only for inbound attachments", () => {
  assert.equal(hasMultimodalMedia(textEvent()), false);
  assert.equal(hasMultimodalMedia({ ...reelEvent(), direction: "echo" }), false);
  assert.equal(hasMultimodalMedia(reelEvent()), true);
  assert.equal(hasMultimodalMedia(insightsEvent()), true);
});

test("mediaUrls returns only URLs passed to it", () => {
  assert.deepEqual(mediaUrls([]), []);
  assert.deepEqual(mediaUrls(["https://cdn.invalid/reel.mp4"]), ["https://cdn.invalid/reel.mp4"]);
});

test("buildMultimodalInput returns null when no mediaUrls", () => {
  assert.equal(buildMultimodalInput(textEvent()), null);
  const input = buildMultimodalInput(reelEvent());
  assert.ok(input);
  assert.deepEqual(input!.media, ["https://cdn.invalid/reel.mp4"]);
  assert.equal(input!.context, "ig_reel Check out this sunset villa Reel");
});

test("extractCreatorHandle finds @handles", () => {
  assert.equal(extractCreatorHandle("Hi @creator_name!"), "@creator_name");
  assert.equal(extractCreatorHandle("Check instagram.com/xyz"), null);
  assert.equal(extractCreatorHandle(null), null);
});

test("looksLikeInsights and looksLikeReel", () => {
  assert.equal(looksLikeInsights("My Insights screenshot"), true);
  assert.equal(looksLikeInsights("Hello"), false);
  assert.equal(looksLikeReel("Check this Reel"), true);
  assert.equal(looksLikeReel("Hello"), false);
});

test("contentTheme detects insights, reel, image, mixed", () => {
  assert.equal(contentTheme(insightsEvent()), "insights_screenshot+text");
  assert.equal(contentTheme(reelEvent()), "reel+text");
  assert.equal(
    contentTheme({ ...reelEvent(), text: null }),
    "image",
  );
  assert.equal(contentTheme(textEvent()), "text_only");
});

test("parseMediaAnalysis extracts handle, followers, views, theme", () => {
  const result = parseMediaAnalysis(
    "Creator @travelblogger, 75k followers, 12k avg views, theme: reel, mentions a villa stay",
    reelEvent(),
  );
  assert.equal(result.handle, "@travelblogger");
  assert.equal(result.followers, 75000);
  assert.equal(result.avgViews, 12000);
  assert.equal(result.contentTheme, "reel+text");
  assert.equal(result.mentionsStay, true);
  assert.ok(result.summary.includes("handle: @travelblogger"));
  assert.ok(result.summary.includes("followers: 75,000"));
});

test("parseMediaAnalysis handles K and M suffixes", () => {
  const k = parseMediaAnalysis("5.5k followers and 2k views", textEvent());
  assert.equal(k.followers, 5500);
  assert.equal(k.avgViews, 2000);

  const m = parseMediaAnalysis("1.2M followers", textEvent());
  assert.equal(m.followers, 1200000);
});

test("parseMediaAnalysis returns nulls when no signals", () => {
  const result = parseMediaAnalysis("Just a nice photo.", textEvent());
  assert.equal(result.handle, null);
  assert.equal(result.followers, null);
  assert.equal(result.avgViews, null);
  assert.equal(result.mentionsStay, false);
});

test("extractCreatorHandle skips our own account and template placeholders", () => {
  assert.equal(extractCreatorHandle("tag @rajkuthirhomestays, I'm @ani.eats"), "@ani.eats");
  assert.equal(extractCreatorHandle("handle: @handle"), null);
});
