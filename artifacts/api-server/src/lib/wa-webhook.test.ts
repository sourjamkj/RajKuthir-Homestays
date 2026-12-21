import test, { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifySignature, parseWebhookPayload, isWithin24h, shouldAutoReply, filterWebhookForHermes } from "./wa-webhook-rules.ts";

/* ------------------------------------------------------------------ *
 * verifySignature
 * ------------------------------------------------------------------ */

describe("verifySignature", () => {
  const SECRET = "test_app_secret_abc123";

  function sign(body: Buffer, secret = SECRET): string {
    const hmac = createHmac("sha256", secret).update(body).digest("hex");
    return `sha256=${hmac}`;
  }

  // The real env var is checked inside the function; we need to set it
  // temporarily for these tests.
  const origSecret = process.env["WHATSAPP_APP_SECRET"];
  const setSecret = (v: string | undefined) => {
    if (v === undefined) delete process.env["WHATSAPP_APP_SECRET"];
    else process.env["WHATSAPP_APP_SECRET"] = v;
  };

  it("accepts a valid signature", () => {
    setSecret(SECRET);
    try {
      const body = Buffer.from('{"entry":[]}');
      assert.equal(verifySignature(body, sign(body)), true);
    } finally {
      setSecret(origSecret);
    }
  });

  it("rejects a tampered body", () => {
    setSecret(SECRET);
    try {
      const body = Buffer.from('{"entry":[]}');
      const sig = sign(body);
      const tampered = Buffer.from('{"entry":[{"malicious":true}]}');
      assert.equal(verifySignature(tampered, sig), false);
    } finally {
      setSecret(origSecret);
    }
  });

  it("rejects a missing signature header", () => {
    setSecret(SECRET);
    try {
      const body = Buffer.from('{"entry":[]}');
      assert.equal(verifySignature(body, undefined), false);
    } finally {
      setSecret(origSecret);
    }
  });

  it("rejects when APP_SECRET is not set", () => {
    setSecret(undefined);
    try {
      const body = Buffer.from('{"entry":[]}');
      assert.equal(verifySignature(body, sign(body, "doesnt_matter")), false);
    } finally {
      setSecret(origSecret);
    }
  });

  it("rejects a wrong algorithm prefix", () => {
    setSecret(SECRET);
    try {
      const body = Buffer.from('{"entry":[]}');
      const hmac = createHmac("sha256", SECRET).update(body).digest("hex");
      assert.equal(verifySignature(body, `sha1=${hmac}`), false);
    } finally {
      setSecret(origSecret);
    }
  });

  it("rejects a malformed hexadecimal signature without throwing", () => {
    setSecret(SECRET);
    try {
      const body = Buffer.from('{"entry":[]}');
      assert.equal(verifySignature(body, "sha256=" + "z".repeat(64)), false);
    } finally {
      setSecret(origSecret);
    }
  });
});

/* ------------------------------------------------------------------ *
 * parseWebhookPayload
 * ------------------------------------------------------------------ */

describe("parseWebhookPayload", () => {
  it("parses a text message", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messaging_product: "whatsapp",
                messages: [
                  {
                    id: "wamid.abc123",
                    from: "919876543210",
                    timestamp: "1700000000",
                    type: "text",
                    text: { body: "Hello" },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const result = parseWebhookPayload(payload);
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0]!.waId, "wamid.abc123");
    assert.equal(result.messages[0]!.phone, "919876543210");
    assert.equal(result.messages[0]!.type, "text");
    assert.equal(result.messages[0]!.text, "Hello");
  });

  it("parses interactive button reply", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messaging_product: "whatsapp",
                messages: [
                  {
                    id: "wamid.btn456",
                    from: "919876543210",
                    timestamp: "1700000001",
                    type: "interactive",
                    interactive: {
                      type: "button_reply",
                      button_reply: { id: "CHECK_DATES", title: "Check dates & price" },
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const result = parseWebhookPayload(payload);
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0]!.type, "interactive");
    assert.equal(result.messages[0]!.text, "CHECK_DATES");
  });

  it("reads a template quick-reply tap as its label", () => {
    const result = parseWebhookPayload({
      entry: [{ changes: [{ value: { messaging_product: "whatsapp", messages: [
        { id: "wamid.qr1", from: "919876543210", timestamp: "1700000002", type: "button", button: { text: "ID HELP", payload: "ID HELP" } },
      ] } }] }],
    });
    assert.equal(result.messages[0]!.type, "button");
    assert.equal(result.messages[0]!.text, "ID HELP");
  });

  it("parses status callbacks", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messaging_product: "whatsapp",
                statuses: [
                  { id: "wamid.sent1", status: "delivered", timestamp: "1700000002" },
                  { id: "wamid.sent2", status: "failed", timestamp: "1700000003", errors: [{ code: 131047, title: "Re-engagement message" }] },
                ],
              },
            },
          ],
        },
      ],
    };

    const result = parseWebhookPayload(payload);
    assert.equal(result.statuses.length, 2);
    assert.equal(result.statuses[0]!.status, "delivered");
    assert.equal(result.statuses[1]!.status, "failed");
    assert.equal(result.statuses[1]!.errorCode, "131047");
    assert.equal(result.statuses[1]!.errorTitle, "Re-engagement message");
  });

  it("ignores entries without messaging_product whatsapp", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messaging_product: "messenger",
                messages: [{ id: "msg1", from: "123", timestamp: "1700000000", type: "text", text: { body: "hi" } }],
              },
            },
          ],
        },
      ],
    };
    const result = parseWebhookPayload(payload);
    assert.equal(result.messages.length, 0);
  });

  it("handles an empty payload", () => {
    const result = parseWebhookPayload({});
    assert.equal(result.messages.length, 0);
    assert.equal(result.statuses.length, 0);
  });

  it("normalises phone numbers via toWhatsappNumber", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messaging_product: "whatsapp",
                messages: [
                  { id: "wamid.x", from: "6290399165", timestamp: "1700000000", type: "text", text: { body: "hi" } },
                ],
              },
            },
          ],
        },
      ],
    };
    const result = parseWebhookPayload(payload);
    assert.equal(result.messages[0]!.phone, "916290399165");
  });

  it("drops reaction messages", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messaging_product: "whatsapp",
                messages: [
                  { id: "wamid.react", from: "919876543210", timestamp: "1700000000", type: "reaction", reaction: { emoji: "👍", message_id: "wamid.orig" } },
                  { id: "wamid.text", from: "919876543210", timestamp: "1700000001", type: "text", text: { body: "Hello" } },
                ],
              },
            },
          ],
        },
      ],
    };
    const result = parseWebhookPayload(payload);
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0]!.waId, "wamid.text");
    assert.equal(result.messages[0]!.type, "text");
  });
});

/* ------------------------------------------------------------------ *
 * isWithin24h
 * ------------------------------------------------------------------ */

describe("WhatsApp Flow batch handling", () => {
  it("parses a native Flow response and binds it to Meta's sender and phone id", () => {
    const payload = { entry: [{ changes: [{ value: {
      messaging_product: "whatsapp", metadata: { phone_number_id: "business-1" },
      messages: [{ id: "wamid.flow1", from: "919876543210", timestamp: "1700000001", type: "interactive", interactive: { type: "nfm_reply", nfm_reply: { name: "flow", response_json: JSON.stringify({ check_in: "2027-01-10" }) } } }],
    } }] }] };
    const result = parseWebhookPayload(payload);
    assert.equal(result.flows.length, 1);
    assert.equal(result.flows[0]!.waId, "wamid.flow1");
    assert.equal(result.flows[0]!.phone, "919876543210");
    assert.equal(result.flows[0]!.phoneNumberId, "business-1");
  });

  it("filters mixed batches and can pass one validated Flow message alone", () => {
    const body = { entry: [{ changes: [{ value: { messaging_product: "whatsapp", messages: [
      { id: "allowed", type: "text", text: { body: "hello" } },
      { id: "other", type: "text", text: { body: "private" } },
      { id: "flow", type: "interactive", interactive: { type: "nfm_reply", nfm_reply: { response_json: "private" } } },
    ], statuses: [{ id: "status" }] } }] }] };
    const ordinary = filterWebhookForHermes(body, new Set(["allowed", "flow"])) as typeof body;
    assert.deepEqual(ordinary.entry[0]!.changes[0]!.value.messages.map((msg) => msg.id), ["allowed"]);
    assert.deepEqual(ordinary.entry[0]!.changes[0]!.value.statuses, []);
    const flowOnly = filterWebhookForHermes(body, new Set(["flow"]), true) as typeof body;
    assert.deepEqual(flowOnly.entry[0]!.changes[0]!.value.messages.map((msg) => msg.id), ["flow"]);
  });
});

describe("isWithin24h", () => {
  it("returns true for a message 1h ago", () => {
    const now = new Date();
    const oneHourAgo = new Date(now.getTime() - 3_600_000);
    assert.equal(isWithin24h(oneHourAgo, now), true);
  });

  it("returns false for a message 25h ago", () => {
    const now = new Date();
    const twentyFiveHoursAgo = new Date(now.getTime() - 25 * 3_600_000);
    assert.equal(isWithin24h(twentyFiveHoursAgo, now), false);
  });

  it("returns false for null", () => {
    assert.equal(isWithin24h(null), false);
  });

  it("returns false for a future inbound timestamp", () => {
    const now = new Date();
    const inTheFuture = new Date(now.getTime() + 60_000);
    assert.equal(isWithin24h(inTheFuture, now), false);
  });
});

/* ------------------------------------------------------------------ *
 * shouldAutoReply
 * ------------------------------------------------------------------ */

describe("shouldAutoReply", () => {
  const origEnabled = process.env["WHATSAPP_AUTOREPLY_ENABLED"];
  const origNumbers = process.env["WHATSAPP_TEST_NUMBERS"];

  it("returns true when autoreply is enabled globally", () => {
    process.env["WHATSAPP_AUTOREPLY_ENABLED"] = "true";
    try {
      assert.equal(shouldAutoReply("919999999999"), true);
    } finally {
      if (origEnabled === undefined) delete process.env["WHATSAPP_AUTOREPLY_ENABLED"];
      else process.env["WHATSAPP_AUTOREPLY_ENABLED"] = origEnabled;
    }
  });

  it("returns true for a test number even when autoreply is off", () => {
    delete process.env["WHATSAPP_AUTOREPLY_ENABLED"];
    process.env["WHATSAPP_TEST_NUMBERS"] = "919876543210,916290399165";
    try {
      assert.equal(shouldAutoReply("919876543210"), true);
      assert.equal(shouldAutoReply("919999999999"), false);
    } finally {
      if (origEnabled === undefined) delete process.env["WHATSAPP_AUTOREPLY_ENABLED"];
      else process.env["WHATSAPP_AUTOREPLY_ENABLED"] = origEnabled;
      if (origNumbers === undefined) delete process.env["WHATSAPP_TEST_NUMBERS"];
      else process.env["WHATSAPP_TEST_NUMBERS"] = origNumbers;
    }
  });

  it("returns false when autoreply is off and no test numbers", () => {
    delete process.env["WHATSAPP_AUTOREPLY_ENABLED"];
    delete process.env["WHATSAPP_TEST_NUMBERS"];
    try {
      assert.equal(shouldAutoReply("919876543210"), false);
    } finally {
      if (origEnabled !== undefined) process.env["WHATSAPP_AUTOREPLY_ENABLED"] = origEnabled;
      if (origNumbers !== undefined) process.env["WHATSAPP_TEST_NUMBERS"] = origNumbers;
    }
  });
});

test("filterWebhookForHermes keeps only the allowed guest's message and drops statuses", () => {
  const body = {
    object: "whatsapp_business_account",
    entry: [{ id: "w", changes: [{ field: "messages", value: {
      metadata: { phone_number_id: "p" },
      messages: [{ id: "a", from: "911", type: "text" }, { id: "b", from: "912", type: "text" }],
      statuses: [{ id: "s" }],
    } }] }],
  };
  const out = filterWebhookForHermes(body, new Set(["b"])) as typeof body;
  const value = out.entry[0]!.changes[0]!.value;
  assert.deepEqual(value.messages.map((m) => m.id), ["b"]);
  assert.deepEqual(value.statuses, []);
  assert.deepEqual((filterWebhookForHermes(body, new Set(["z"])) as typeof body).entry, []);
});

test("the owner's messages from the WhatsApp Business app (coexistence echoes) are picked up for the guest thread", () => {
  const body = {
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "smb_message_echoes", value: {
      messaging_product: "whatsapp",
      message_echoes: [
        { id: "wamid.E1", to: "919830012345", timestamp: "1797276000", type: "text", text: { body: "Yes, 9 am is fine" } },
        { id: "wamid.E2", to: "919830012345", timestamp: "1797276001", type: "image" },
        { id: "", to: "919830012345", timestamp: "1797276002", type: "text" },
      ],
    } }] }],
  };
  const parsed = parseWebhookPayload(body as never);
  assert.equal(parsed.messages.length, 0);
  assert.deepEqual(parsed.ownerEchoes?.map((e) => [e.waId, e.phone, e.text]), [
    ["wamid.E1", "919830012345", "Yes, 9 am is fine"],
    ["wamid.E2", "919830012345", "[image sent from the WhatsApp app]"],
  ]);
});
