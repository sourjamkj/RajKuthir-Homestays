import test, { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifySignature, parseMessaging, withinReplyWindow, splitByBytes, stripUrls, shouldAlertNewDm, type IgEvent } from "./ig-rules.ts";

const SECRET = "fake_app_secret_for_tests";
const ACCOUNT = "17841000000000001";
const GUEST = "18000000000000002";

const sign = (body: Buffer, secret = SECRET) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

describe("verifySignature", () => {
  const body = Buffer.from('{"object":"instagram","entry":[]}');

  it("accepts a valid signature", () => {
    assert.equal(verifySignature(body, sign(body), SECRET), true);
  });

  it("rejects a signature made with another secret", () => {
    assert.equal(verifySignature(body, sign(body, "other"), SECRET), false);
  });

  it("rejects a tampered body", () => {
    assert.equal(verifySignature(Buffer.from('{"tampered":true}'), sign(body), SECRET), false);
  });

  it("rejects a missing header, malformed header or missing secret", () => {
    assert.equal(verifySignature(body, undefined, SECRET), false);
    assert.equal(verifySignature(body, "sha1=" + "a".repeat(64), SECRET), false);
    assert.equal(verifySignature(body, "sha256=abc", SECRET), false);
    assert.equal(verifySignature(body, sign(body), undefined), false);
    assert.equal(verifySignature(body, sign(body), ""), false);
  });
});

describe("parseMessaging", () => {
  const msg = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    object: "instagram",
    entry: [
      {
        id: ACCOUNT,
        messaging: [{ sender: { id: GUEST }, recipient: { id: ACCOUNT }, timestamp: 1700000000000, message: { mid: "m.1", ...message }, ...extra }],
      },
    ],
  });

  it("reads an inbound text message from the guest", () => {
    assert.deepEqual(parseMessaging(msg({ text: "Hi" }), ACCOUNT), [
      { mid: "m.1", igsid: GUEST, direction: "in", msgType: "text", text: "Hi", timestampMs: 1700000000000 },
    ]);
  });

  it("ignores entries whose id is not this account", () => {
    const payload = msg({ text: "Hi" });
    assert.deepEqual(parseMessaging(payload, "99999"), []);
  });

  it("treats an echo as outbound and keys it by the recipient (the guest)", () => {
    const payload = msg({ text: "Hello", is_echo: true }, { sender: { id: ACCOUNT }, recipient: { id: GUEST } });
    const [ev] = parseMessaging(payload, ACCOUNT);
    assert.equal(ev!.direction, "echo");
    assert.equal(ev!.igsid, GUEST);
  });

  it("classifies unsupported, deleted, story reply and attachment messages", () => {
    assert.equal(parseMessaging(msg({ is_unsupported: true }), ACCOUNT)[0]!.msgType, "unsupported");
    assert.equal(parseMessaging(msg({}), ACCOUNT)[0]!.msgType, "unsupported");
    assert.equal(parseMessaging(msg({ is_deleted: true }), ACCOUNT)[0]!.msgType, "deleted");
    assert.equal(parseMessaging(msg({ text: "Nice", reply_to: { story: { url: "https://x.invalid/s" } } }), ACCOUNT)[0]!.msgType, "story_reply");
  });

  it("stores only the attachment type, never a media URL", () => {
    const [ev] = parseMessaging(msg({ attachments: [{ type: "image", payload: { url: "https://cdn.invalid/secret.jpg" } }] }), ACCOUNT);
    assert.equal(ev!.msgType, "attachment");
    assert.equal(ev!.text, "image");
    assert.ok(!JSON.stringify(ev).includes("cdn.invalid"));
  });

  it("skips reads, reactions and postbacks without a message", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: ACCOUNT,
          messaging: [
            { sender: { id: GUEST }, recipient: { id: ACCOUNT }, timestamp: 1, read: { mid: "m.1" } },
            { sender: { id: GUEST }, recipient: { id: ACCOUNT }, timestamp: 2, reaction: { mid: "m.1", action: "react" } },
            { sender: { id: GUEST }, recipient: { id: ACCOUNT }, timestamp: 3, postback: { payload: "X" } },
          ],
        },
      ],
    };
    assert.deepEqual(parseMessaging(payload, ACCOUNT), []);
  });

  it("returns nothing for a non-instagram or malformed payload", () => {
    assert.deepEqual(parseMessaging({ object: "page", entry: [] }, ACCOUNT), []);
    assert.deepEqual(parseMessaging(null, ACCOUNT), []);
    assert.deepEqual(parseMessaging("nope", ACCOUNT), []);
  });
});

describe("withinReplyWindow", () => {
  const now = new Date("2026-12-08T12:00:00Z");
  it("is open at 23h59 and closed at 24h01", () => {
    assert.equal(withinReplyWindow(new Date(now.getTime() - (24 * 60 - 1) * 60_000), now), true);
    assert.equal(withinReplyWindow(new Date(now.getTime() - (24 * 60 + 1) * 60_000), now), false);
  });
  it("is closed with no inbound message", () => {
    assert.equal(withinReplyWindow(null, now), false);
  });
});

describe("splitByBytes", () => {
  it("keeps short text whole", () => {
    assert.deepEqual(splitByBytes("Hello there", 1000), ["Hello there"]);
  });

  it("keeps every piece within the byte limit, with Bengali text", () => {
    const text = "নমস্কার আপনাকে স্বাগতম। ".repeat(200);
    const pieces = splitByBytes(text, 1000);
    assert.ok(pieces.length > 1);
    for (const p of pieces) assert.ok(Buffer.byteLength(p, "utf8") <= 1000);
    assert.equal(pieces.join(" ").replace(/\s+/g, " ").trim(), text.replace(/\s+/g, " ").trim());
  });

  it("never splits an emoji or a Bengali code point", () => {
    const text = "😀".repeat(400); // 4 bytes each, no spaces: forced hard cuts
    const pieces = splitByBytes(text, 1000);
    for (const p of pieces) {
      assert.ok(Buffer.byteLength(p, "utf8") <= 1000);
      assert.equal(p, "😀".repeat(p.length / 2));
    }
    assert.equal(pieces.join(""), text);
  });
});

describe("stripUrls", () => {
  it("removes http(s) and www links", () => {
    assert.equal(stripUrls("See https://example.invalid/a?b=1 now"), "See now");
    assert.equal(stripUrls("Visit www.example.invalid today."), "Visit today.");
  });
  it("removes bare domain-looking links", () => {
    assert.equal(stripUrls("Book at rajkuthirhomestays.casa/book please"), "Book at please");
  });
  it("leaves ordinary text alone", () => {
    assert.equal(stripUrls("Mr. Sharma pays 2900 rupees."), "Mr. Sharma pays 2900 rupees.");
  });
});

test("owner alert fires only for a freshly stored guest message with the switch on", () => {
  const inbound: IgEvent = { mid: "fake_mid_1", igsid: GUEST, direction: "in", msgType: "text", text: null, timestampMs: 0 };
  const echo: IgEvent = { ...inbound, mid: "fake_mid_2", direction: "echo" };
  assert.equal(shouldAlertNewDm([inbound], true), true);
  assert.equal(shouldAlertNewDm([inbound], false), false, "switch off");
  assert.equal(shouldAlertNewDm([echo], true), false, "echo is ours, not a guest");
  assert.equal(shouldAlertNewDm([], true), false, "duplicate retry stores nothing new");
  assert.equal(shouldAlertNewDm([echo, inbound], true), true);
});

test("app.ts keeps the raw body for the Instagram webhook", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const app = readFileSync(path.join(here, "../app.ts"), "utf8");
  assert.match(app, /req\.url === "\/webhooks\/instagram"/);
  assert.match(app, /app\.use\(igWebhookRouter\)/);
});
