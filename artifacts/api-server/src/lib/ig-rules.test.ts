import test, { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractGraphMediaMap,
  extractMessagingMediaMap,
  verifySignature,
  parseMessaging,
  parseIgGraphConversations,
  withinReplyWindow,
  splitByBytes,
  stripUrls,
  shouldAlertNewDm,
  replyProblem,
  type IgEvent,
} from "./ig-rules.ts";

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

  it("keeps URL-free Reel captions and sender notes alongside attachment type", () => {
    const [ev] = parseMessaging(
      msg({
        text: "Can we automate DMs like this? https://evil.invalid/x",
        attachments: [{ type: "ig_reel", payload: { url: "https://cdn.invalid/video.mp4", title: "AI hotel automation https://spam.invalid" } }],
      }),
      ACCOUNT,
    );
    assert.equal(ev!.msgType, "attachment");
    assert.ok(ev!.text?.includes("Can we automate DMs like this?"));
    assert.ok(ev!.text?.includes("ig_reel: AI hotel automation"));
    assert.ok(!JSON.stringify(ev).includes("cdn.invalid"));
    assert.ok(!JSON.stringify(ev).includes("evil.invalid"));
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

describe("replyProblem", () => {
  const now = new Date("2026-12-08T10:00:00Z");
  const open = new Date(now.getTime() - 60 * 60 * 1000);
  const ok = { igsid: GUEST, text: "Hello", switchOn: true, connected: true, lastInboundAt: open, msSinceLastSend: 5000, now };

  it("allows a short reply inside the window", () => {
    assert.equal(replyProblem(ok), null);
  });

  it("refuses in order: switch off, not connected, bad id, empty text", () => {
    assert.deepEqual(replyProblem({ ...ok, switchOn: false }), { status: 409, error: "Instagram is switched off" });
    assert.equal(replyProblem({ ...ok, connected: false })?.status, 503);
    assert.equal(replyProblem({ ...ok, igsid: "abc" })?.status, 400);
    assert.equal(replyProblem({ ...ok, text: "" })?.status, 400);
  });

  it("closes the window at 24 hours and says the guest must message again", () => {
    const stale = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    assert.equal(replyProblem({ ...ok, lastInboundAt: stale })?.status, 409);
    assert.equal(replyProblem({ ...ok, lastInboundAt: null })?.status, 409);
  });

  it("enforces 1000 UTF-8 bytes at the boundary, counting Bengali (3 bytes) and emoji (4 bytes)", () => {
    assert.equal(replyProblem({ ...ok, text: "আ".repeat(333) }), null); // 999 bytes
    assert.equal(replyProblem({ ...ok, text: "আ".repeat(334) })?.status, 413); // 1002 bytes
    assert.equal(replyProblem({ ...ok, text: "😀".repeat(250) }), null); // 1000 bytes
    assert.equal(replyProblem({ ...ok, text: "😀".repeat(251) })?.status, 413); // 1004 bytes
  });

  it("spaces sends at least one second apart", () => {
    assert.equal(replyProblem({ ...ok, msSinceLastSend: 999 })?.status, 429);
    assert.equal(replyProblem({ ...ok, msSinceLastSend: 1000 }), null);
  });
});

describe("parseIgGraphConversations", () => {
  it("parses Graph conversations chronologically, strips URLs from attachments, and extracts nextCursor", () => {
    const res = parseIgGraphConversations(
      {
        data: [
          {
            participants: { data: [{ id: ACCOUNT, username: "rajkuthir" }, { id: GUEST, username: "creator_x", name: "Creator X" }] },
            messages: {
              data: [
                { id: "m2", created_time: "2026-12-08T10:05:00Z", from: { id: ACCOUNT }, to: { data: [{ id: GUEST }] }, message: "Thanks!" },
                {
                  id: "m1",
                  created_time: "2026-12-08T10:00:00Z",
                  from: { id: GUEST },
                  to: { data: [{ id: ACCOUNT }] },
                  message: "Collab? https://cdn.invalid/x",
                  attachments: { data: [{ type: "image" }] },
                },
              ],
            },
          },
        ],
        paging: { next: "https://graph.facebook.com/next", cursors: { after: "cursor_abc" } },
      },
      ACCOUNT,
    );
    assert.equal(res.nextCursor, "cursor_abc");
    assert.equal(res.conversations.length, 1);
    const c = res.conversations[0]!;
    assert.equal(c.igsid, GUEST);
    assert.equal(c.username, "creator_x");
    assert.equal(c.displayName, "Creator X");
    assert.equal(c.events.map((e) => e.mid).join(","), "m1,m2");
    assert.equal(c.events[0]!.direction, "in");
    assert.ok(!JSON.stringify(c).includes("cdn.invalid"));
  });
});

describe("extractMessagingMediaMap & extractGraphMediaMap", () => {
  it("extracts webhook attachment URLs and story_reply URLs keyed by mid", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: ACCOUNT,
          messaging: [
            {
              sender: { id: GUEST },
              recipient: { id: ACCOUNT },
              timestamp: 1000,
              message: {
                mid: "m_att",
                attachments: [
                  { type: "image", mime_type: "image/jpeg", payload: { url: "https://cdn.example/img.jpg", title: "Insights" } },
                  { type: "ig_reel", payload: { url: "https://cdn.example/reel.mp4", title: "Tour" } },
                ],
                reply_to: { story: { url: "https://cdn.example/story.jpg" } },
              },
            },
          ],
        },
      ],
    };
    const map = extractMessagingMediaMap(payload, ACCOUNT);
    const items = map.get("m_att") ?? [];
    assert.equal(items.length, 3);
    assert.equal(items[0]!.type, "image");
    assert.equal(items[0]!.url, "https://cdn.example/img.jpg");
    assert.equal(items[0]!.mimeType, "image/jpeg");
    assert.equal(items[1]!.type, "ig_reel");
    assert.equal(items[2]!.type, "story_reply");
    assert.equal(items[2]!.url, "https://cdn.example/story.jpg");
  });

  it("extracts Graph attachment URLs keyed by message id", () => {
    const payload = {
      data: [
        {
          participants: { data: [{ id: ACCOUNT }, { id: GUEST }] },
          messages: {
            data: [
              {
                id: "m_graph",
                from: { id: GUEST },
                attachments: {
                  data: [
                    { mime_type: "image/png", name: "reach.png", image_data: { url: "https://cdn.example/reach.png" } },
                  ],
                },
              },
            ],
          },
        },
      ],
    };
    const map = extractGraphMediaMap(payload, ACCOUNT);
    const items = map.get("m_graph") ?? [];
    assert.equal(items.length, 1);
    assert.equal(items[0]!.type, "image");
    assert.equal(items[0]!.url, "https://cdn.example/reach.png");
    assert.equal(items[0]!.title, "reach.png");
    assert.equal(items[0]!.mimeType, "image/png");
  });
});
