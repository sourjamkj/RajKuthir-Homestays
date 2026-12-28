import test, { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fetchCreatorPublicStats, sendIgButtonCard, sendIgText, igConnected } from "./ig-client.ts";

const TOKEN = "fake_token_for_tests";
const ACCOUNT = "17841000000000001";
const GUEST = "18000000000000002";

const reply = (status: number, body: unknown) => async () =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("sendIgText", () => {
  beforeEach(() => {
    process.env["INSTAGRAM_ACCESS_TOKEN"] = TOKEN;
    process.env["INSTAGRAM_ACCOUNT_ID"] = ACCOUNT;
  });
  afterEach(() => {
    delete process.env["INSTAGRAM_ACCESS_TOKEN"];
    delete process.env["INSTAGRAM_ACCOUNT_ID"];
  });

  it("posts recipient and text with a bearer token and returns the message id", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      seen = { url: String(url), init: init! };
      return new Response(JSON.stringify({ recipient_id: GUEST, message_id: "mid_fake_1" }), { status: 200 });
    }) as typeof fetch;

    const result = await sendIgText(GUEST, "Hi", fetchFn);

    assert.deepEqual(result, { ok: true, mid: "mid_fake_1" });
    assert.equal(seen?.url, `https://graph.instagram.com/v25.0/${ACCOUNT}/messages`);
    assert.equal((seen?.init.headers as Record<string, string>).Authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(JSON.parse(String(seen?.init.body)), { recipient: { id: GUEST }, message: { text: "Hi" } });
  });

  it("uses graph.facebook.com for Unified Login EAA tokens", async () => {
    process.env["INSTAGRAM_ACCESS_TOKEN"] = "EAA_unified_fake";
    let seenUrl = "";
    const fetchFn = (async (url: string | URL | Request) => {
      seenUrl = String(url);
      return new Response(JSON.stringify({ recipient_id: GUEST, message_id: "mid_fake_eaa" }), { status: 200 });
    }) as typeof fetch;

    const result = await sendIgText(GUEST, "Hi", fetchFn);

    assert.deepEqual(result, { ok: true, mid: "mid_fake_eaa" });
    assert.equal(seenUrl, `https://graph.facebook.com/v25.0/${ACCOUNT}/messages`);
  });

  it("never returns the token, even when Meta echoes it in the error", async () => {
    const fetchFn = reply(400, { error: { message: `Invalid OAuth access token ${TOKEN}`, code: 190 } }) as typeof fetch;
    const result = await sendIgText(GUEST, "Hi", fetchFn);
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(TOKEN));
    assert.match(JSON.stringify(result), /redacted/);
  });

  it("returns a generic error when the network fails", async () => {
    const fetchFn = (async () => {
      throw new Error(`socket hang up ${TOKEN}`);
    }) as typeof fetch;
    const result = await sendIgText(GUEST, "Hi", fetchFn);
    assert.deepEqual(result, { ok: false, error: "Could not reach Instagram." });
  });

  it("refuses when credentials are missing", async () => {
    delete process.env["INSTAGRAM_ACCESS_TOKEN"];
    assert.equal(igConnected(), false);
    const result = await sendIgText(GUEST, "Hi", reply(200, {}) as typeof fetch);
    assert.equal(result.ok, false);
  });
});

test("sendIgButtonCard sends a generic template and blocks off-origin URLs", async () => {
  process.env["INSTAGRAM_ACCESS_TOKEN"] = TOKEN;
  process.env["INSTAGRAM_ACCOUNT_ID"] = ACCOUNT;
  const blocked = await sendIgButtonCard(GUEST, { title: "Hi", subtitle: "Sub", url: "https://evil.example/x", buttonTitle: "Pay" });
  assert.equal(blocked.ok, false);

  let sentBody: unknown;
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    sentBody = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ recipient_id: GUEST, message_id: "mid_btn_1" }), { status: 200 });
  }) as typeof fetch;

  const ok = await sendIgButtonCard(
    GUEST,
    { title: "Pay advance", subtitle: "Raj Kuthir", url: "https://rajkuthirhomestays.casa/pay#tok1", buttonTitle: "Pay Advance" },
    fetchFn,
  );
  assert.deepEqual(ok, { ok: true, mid: "mid_btn_1" });
  assert.equal((sentBody as { message: { attachment: { payload: { template_type: string } } } }).message.attachment.payload.template_type, "generic");
  delete process.env["INSTAGRAM_ACCESS_TOKEN"];
  delete process.env["INSTAGRAM_ACCOUNT_ID"];
});

test("igConnected needs both the token and the account id", () => {
  delete process.env["INSTAGRAM_ACCESS_TOKEN"];
  delete process.env["INSTAGRAM_ACCOUNT_ID"];
  assert.equal(igConnected(), false);
});

describe("fetchCreatorPublicStats", () => {
  beforeEach(() => {
    process.env["INSTAGRAM_ACCESS_TOKEN"] = "EAA_unified_fake";
    process.env["INSTAGRAM_ACCOUNT_ID"] = ACCOUNT;
  });
  afterEach(() => {
    delete process.env["INSTAGRAM_ACCESS_TOKEN"];
    delete process.env["INSTAGRAM_ACCOUNT_ID"];
  });

  it("asks Meta for views, likes and comments and returns the numbers", async () => {
    let url = "";
    const fetchFn = (async (u: string | URL | Request) => {
      url = decodeURIComponent(String(u));
      return new Response(JSON.stringify({ business_discovery: { followers_count: 5, media: { data: [{ view_count: 9 }] } } }), { status: 200 });
    }) as typeof fetch;
    const r = await fetchCreatorPublicStats("@some.creator", fetchFn);
    assert.equal(r.stats?.views, 9);
    assert.match(url, /business_discovery\.username\(some\.creator\)\{followers_count,follows_count,media\.limit\(25\)\{caption,like_count,comments_count,view_count\}\}$/);
    assert.doesNotMatch(url, /EAA_/);
  });

  it("always gives a reason instead of numbers when it can't", async () => {
    const refused = await fetchCreatorPublicStats("@x", reply(400, { error: { code: 10, message: "EAA_unified_fake" } }) as typeof fetch);
    assert.match(refused.reason ?? "", /permission/);
    assert.doesNotMatch(JSON.stringify(refused), /EAA_/);
    const down = await fetchCreatorPublicStats("@x", (async () => { throw new Error("net"); }) as typeof fetch);
    assert.equal(down.reason, "Meta didn't answer in time");
    assert.match((await fetchCreatorPublicStats("not a name")).reason ?? "", /valid Instagram name/);
    process.env["INSTAGRAM_ACCESS_TOKEN"] = TOKEN;
    assert.match((await fetchCreatorPublicStats("@x")).reason ?? "", /can't look up/);
  });
});
