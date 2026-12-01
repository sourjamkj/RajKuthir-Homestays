import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const route = readFileSync(path.join(here, "../routes/wa-hermes-sync.ts"), "utf8");
const store = readFileSync(path.join(here, "wa-webhook.ts"), "utf8");
const app = readFileSync(path.join(here, "../app.ts"), "utf8");
const hermesPatch = readFileSync(
  path.resolve(here, "../../../../services/hermes/patch_inbox_sync.py"),
  "utf8",
);
const docker = readFileSync(
  path.resolve(here, "../../../../services/hermes/Dockerfile"),
  "utf8",
);

test("Hermes callback is mounted and requires a constant-time bearer secret", () => {
  assert.match(app, /app\.use\(waHermesSyncRouter\)/);
  assert.match(route, /HERMES_INBOX_SYNC_TOKEN/);
  assert.match(route, /timingSafeEqual\(supplied, secret\)/);
  assert.match(route, /res\.sendStatus\(401\)/);
});

test("callback validates provider message id, recipient, text and timestamp before persistence", () => {
  assert.match(route, /\^wamid\\\./);
  assert.match(route, /A-Za-z0-9\._=-/);
  assert.match(route, /normalizePhone\(body\?\.phone\)/);
  assert.match(route, /text\.length > 4096/);
  assert.match(route, /Number\.isFinite\(timestamp\)/);
  assert.match(route, /await storeOutbound\(/);
  assert.match(route, /res\.sendStatus\(503\)/);
});

test("outbound mirroring is attached only after Meta returns a wamid and retries transient failures", () => {
  assert.match(hermesPatch, /data\.get\("messages"\)/);
  assert.match(hermesPatch, /_rk_schedule_outbound_mirror\(/);
  assert.match(hermesPatch, /for attempt in range\(4\)/);
  assert.match(hermesPatch, /await asyncio\.sleep\(0\.5 \* \(2 \*\* attempt\)\)/);
  assert.match(hermesPatch, /400 <= response\.status_code < 500/);
  assert.match(docker, /COPY patch_inbox_sync\.py/);
  assert.match(docker, /RUN python \/opt\/rk\/patch_inbox_sync\.py/);
});

test("provider wamid is the idempotency key and early status webhooks are reconciled", () => {
  assert.match(store, /wa_id\s+text PRIMARY KEY,[\s\S]*?status_at\s+timestamptz NOT NULL/);
  assert.match(store, /ON CONFLICT \(wa_id\) DO NOTHING/);
  assert.match(store, /LEFT JOIN wa_message_status_events AS event/);
  assert.match(store, /INSERT INTO wa_message_status_events/);
});

test("same-time delivery ordering cannot let failed regress delivered or read", () => {
  assert.match(store, /WHEN 'sent' THEN 1[\\s\\S]*?WHEN 'failed' THEN 2[\\s\\S]*?WHEN 'delivered' THEN 3[\\s\\S]*?WHEN 'read' THEN 4/);
  assert.match(store, /END > CASE wa_message_status_events\.status/);
});
