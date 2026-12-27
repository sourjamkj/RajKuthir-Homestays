import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL, so `pnpm test` still runs anywhere.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("Arrival pack Wi-Fi seed (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  process.env["DATABASE_URL"] = url;
  const { pool } = await import("@workspace/db");
  const { getGuestInfo, hasGuestInfo, seedWifiFromPosterOnce, setGuestInfo } = await import("./guest-info-repo");
  const { stayPack, wifiQrText } = await import("./stay-pack-rules");
  await pool.query("CREATE TABLE IF NOT EXISTS app_settings (key text PRIMARY KEY, value text, updated_at timestamptz NOT NULL DEFAULT now())");
  beforeEach(() => pool.query("DELETE FROM app_settings WHERE key LIKE 'guest_info%'"));
  after(() => pool.end());

  const poster = async () => ({ wifiSsid: "MKJ-NETWORK", wifiPassword: "from-poster" });
  const contacts = [{ label: "Caretaker", name: "S", phone: "+91 1" }];

  test("an empty password is filled once, keeping the notes and contacts, and one cleared later stays cleared", async () => {
    await setGuestInfo({ wifiSsid: "", wifiPassword: "", arrival: "Blue gate", contacts });
    assert.equal(await seedWifiFromPosterOnce(poster), "filled");
    assert.deepEqual(await getGuestInfo(), { wifiSsid: "MKJ-NETWORK", wifiPassword: "from-poster", arrival: "Blue gate", contacts });
    await setGuestInfo({ ...(await getGuestInfo()), wifiPassword: "" });
    assert.equal(await seedWifiFromPosterOnce(poster), "done before");
    assert.equal((await getGuestInfo()).wifiPassword, "");
  });

  test("a pack that was never saved is filled too; a saved password is never touched", async () => {
    assert.equal(await seedWifiFromPosterOnce(poster), "filled");
    await pool.query("DELETE FROM app_settings WHERE key LIKE 'guest_info%'");
    await setGuestInfo({ wifiSsid: "Mine", wifiPassword: "mine", arrival: "", contacts: [] });
    assert.equal(await seedWifiFromPosterOnce(poster), "kept");
    assert.equal((await getGuestInfo()).wifiPassword, "mine");
  });

  test("a blank network name reads back as the poster's, and a name alone is not a published pack", async () => {
    assert.equal((await getGuestInfo()).wifiSsid, "MKJ-NETWORK", "never saved");
    assert.equal(hasGuestInfo(await getGuestInfo()), false);
    const saved = await setGuestInfo({ wifiSsid: " ", wifiPassword: "mine", arrival: "", contacts: [] });
    assert.equal(saved.wifiSsid, "MKJ-NETWORK");
    assert.equal(hasGuestInfo(await getGuestInfo()), true);
    // The row saved on 27 Dec 2026 holds an empty name.
    await pool.query("UPDATE app_settings SET value = $1 WHERE key = 'guest_info'", [JSON.stringify({ wifiSsid: "", wifiPassword: "mine" })]);
    assert.equal((await getGuestInfo()).wifiSsid, "MKJ-NETWORK");
  });

  test("changing the saved password changes what the guest's page and QR carry on the next load", async () => {
    const phones = { host: "+91 1", caretaker: "+91 2" };
    const load = async () => stayPack(await getGuestInfo(), phones);
    await setGuestInfo({ wifiSsid: "MKJ-NETWORK", wifiPassword: "old-one", arrival: "", contacts: [] });
    const before = await load();
    await setGuestInfo({ wifiSsid: "MKJ-NETWORK", wifiPassword: "new-one", arrival: "", contacts: [] });
    const next = await load();
    assert.equal(next.wifiPassword, "new-one");
    assert.notEqual(wifiQrText(next.wifiSsid, next.wifiPassword), wifiQrText(before.wifiSsid, before.wifiPassword));
  });
}
