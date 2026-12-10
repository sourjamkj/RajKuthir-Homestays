import { test } from "node:test";
import assert from "node:assert/strict";

import { whatsappSendDecision } from "./whatsapp-send-mode.ts";

test("manual mode opens the owner's own WhatsApp and says nothing about the API", () => {
  assert.deepEqual(whatsappSendDecision({ mode: 'manual', ready: false }), {
    path: 'manual',
    blockedReason: null,
  });
});

test("an unset mode is manual too: the API is not switched on yet", () => {
  assert.deepEqual(whatsappSendDecision({ mode: undefined, ready: true }), {
    path: 'manual',
    blockedReason: null,
  });
});

test("API mode with everything in place sends through the Cloud API", () => {
  assert.deepEqual(whatsappSendDecision({ mode: 'api', ready: true }), {
    path: 'api',
    blockedReason: null,
  });
});

test("API mode names what is missing on Railway instead of falling back", () => {
  const decision = whatsappSendDecision({
    mode: 'api',
    ready: false,
    missing: ['WHATSAPP_ACCESS_TOKEN is not set on Railway', 'WHATSAPP_ENABLED is not "true" on Railway'],
  });
  assert.equal(decision.path, 'api');
  assert.match(decision.blockedReason ?? '', /WHATSAPP_ACCESS_TOKEN/);
  assert.match(decision.blockedReason ?? '', /WHATSAPP_ENABLED/);
  assert.doesNotMatch(decision.blockedReason ?? '', /wa\.me|WhatsApp link/);
});

test("API mode that is not ready for an unknown reason still blocks", () => {
  const decision = whatsappSendDecision({ mode: 'api', ready: false });
  assert.equal(decision.path, 'api');
  assert.match(decision.blockedReason ?? '', /not ready/);
});
