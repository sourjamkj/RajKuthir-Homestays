import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { IgEvent } from "./ig-rules";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("the Approve card after the host's own offer (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  const { ownTestDatabase } = await import("./dbtest-schema");
  const { pool } = await ownTestDatabase(url, "collab_card_test");
  const { ensureIgTables } = await import("./ig-repo");
  const { setOwnerSettingsState } = await import("./owner-settings-state");
  const { runCollabNegotiationStep } = await import("./collab-negotiate");
  const { listCollabTrace } = await import("./collab-repo");
  await ensureIgTables();
  setOwnerSettingsState({ hermesCollab: true, hermesCollabOffer: true } as never);
  process.env["INSTAGRAM_ACCESS_TOKEN"] = "EAA_fake";
  process.env["INSTAGRAM_ACCOUNT_ID"] = "17841000000000001";
  const realFetch = globalThis.fetch;
  after(() => {
    globalThis.fetch = realFetch;
    return pool.end();
  });

  const cardFor = async (igsid: string, meta: () => Response) => {
    let lookups = 0;
    globalThis.fetch = (async (u: string | URL | Request) => {
      if (!String(u).includes("business_discovery")) throw new Error("no network in tests");
      lookups += 1;
      return meta();
    }) as typeof fetch;
    await pool.query("INSERT INTO ig_conversations (igsid, username) VALUES ($1, 'creator')", [igsid]);
    const event = (text: string, direction: "in" | "echo", timestampMs: number): IgEvent => ({ mid: `m${timestampMs}`, igsid, direction, msgType: "text", text, timestampMs, sentBy: null }) as IgEvent;
    const now = Date.now();
    const events = [event("We'd love to host you: a complimentary 2-night weeknight stay", "echo", now + 1_000), event("Okay", "in", now + 2_000)];
    const step = await runCollabNegotiationStep(igsid, "instagram", events, null, "@creator");
    assert.equal(step.submitted, true);
    assert.equal(lookups, 1);
    return (await listCollabTrace()).find((t) => t.senderRef === igsid && t.event === "analysis")!.detail;
  };

  test("carries Meta's numbers when the host typed the offer himself", async () => {
    const card = await cardFor("111", () => Response.json({ business_discovery: { followers_count: 50_000, media: { data: [{ view_count: 1_000, like_count: 100, comments_count: 5 }] } } }));
    assert.match(card, /50,000 followers/);
    assert.match(card, /1,000 views on a typical Reel/);
  });

  test("says why when Meta refuses", async () => {
    const card = await cardFor("222", () => Response.json({ error: { code: 10 } }, { status: 400 }));
    assert.match(card, /Meta lookup: no figures\. Meta refused it \(code 10\)/);
  });
}
