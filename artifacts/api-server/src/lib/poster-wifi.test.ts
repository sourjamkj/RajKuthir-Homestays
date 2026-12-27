import { test } from "node:test";
import assert from "node:assert/strict";

import { posterWifi } from "./poster-wifi.ts";
import { POSTER_WIFI_SSID } from "./stay-pack-rules.ts";

test("the poster's Wi-Fi QR is readable and is for the villa's network", async () => {
  const wifi = await posterWifi();
  assert.equal(wifi?.wifiSsid, POSTER_WIFI_SSID);
  assert.ok(Boolean(wifi?.wifiPassword), "it carries a password"); // a Boolean, so a failure never prints it
});
