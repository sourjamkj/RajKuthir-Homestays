import { test } from "node:test";
import assert from "node:assert/strict";

import { POSTER_WIFI_SSID, parseWifiQr, stayPack, wifiMissingAlert, wifiQrText, withPosterWifi } from "./stay-pack-rules.ts";

const phones = { host: "+91 62903 99165", caretaker: "+91 78726 85558" };
const empty = { wifiSsid: POSTER_WIFI_SSID, wifiPassword: "", arrival: "", contacts: [] };

test("an empty Arrival pack still gives the guest the poster's details", () => {
  const pack = stayPack(empty, phones);
  assert.equal(pack.wifiSsid, POSTER_WIFI_SSID);
  assert.equal(pack.wifiPassword, "", "the password is never made up");
  assert.equal(pack.contacts[0]!.phone, phones.host);
  assert.equal(pack.contacts[1]!.phone, phones.caretaker);
  assert.ok(pack.contacts.length >= 7);
  assert.equal(pack.hostWhatsappUrl, "https://wa.me/916290399165");
  assert.ok(pack.houseRules.length > 10);
});

test("what the owner saved in the Arrival pack wins", () => {
  const saved = { wifiSsid: "Villa", wifiPassword: "secret", arrival: "Gate code at the caretaker", contacts: [{ label: "Caretaker", name: "S", phone: "+91 1" }] };
  const pack = stayPack(saved, phones);
  assert.equal(pack.wifiSsid, "Villa");
  assert.equal(pack.wifiPassword, "secret");
  assert.deepEqual(pack.contacts, saved.contacts);
  assert.equal(pack.arrival, saved.arrival);
});

test("the default caretaker is named, with her hours", () => {
  const pack = stayPack(empty, phones);
  assert.equal(pack.contacts[1]!.name, "Sushrita");
  assert.equal(pack.caretakerUntil, "6 PM");
  assert.ok(pack.notices.some((n) => n.includes("6 PM")));
});

test("the Wi-Fi QR text escapes the characters the scheme reserves", () => {
  assert.equal(wifiQrText("MKJ-NETWORK", "pa;ss:1"), "WIFI:T:WPA;S:MKJ-NETWORK;P:pa\\;ss\\:1;;");
});

test("a missing Wi-Fi password alerts the owner once a day per stay, not on every page load", () => {
  const stay = { bookingId: "b1", guestName: "Asha Roy", reference: "RK-22DEC-ABCDE" };
  const a = wifiMissingAlert(stay, "2026-12-22");
  assert.match(a.body, /Asha Roy \(RK-22DEC-ABCDE\).*Arrival pack/);
  assert.equal(a.dedupeKey, wifiMissingAlert(stay, "2026-12-22").dedupeKey);
  assert.notEqual(a.dedupeKey, wifiMissingAlert(stay, "2026-12-23").dedupeKey);
  assert.notEqual(a.dedupeKey, wifiMissingAlert({ ...stay, bookingId: "b2" }, "2026-12-22").dedupeKey);
});

test("a Wi-Fi QR's text reads back to the network and password, reserved characters included", () => {
  const wifi = { wifiSsid: "Vil;la", wifiPassword: 'S:a\\b;P:"1,' };
  assert.deepEqual(parseWifiQr(wifiQrText(wifi.wifiSsid, wifi.wifiPassword)), wifi);
  assert.equal(parseWifiQr("https://example.com"), null);
  assert.equal(parseWifiQr("WIFI:T:nopass;S:Open;;"), null);
});

test("the poster's Wi-Fi fills in only when no password is saved, and never under another network's name", () => {
  const poster = { wifiSsid: POSTER_WIFI_SSID, wifiPassword: "poster" };
  assert.equal(withPosterWifi(empty, poster).wifiPassword, "poster");
  assert.equal(withPosterWifi({ ...empty, wifiSsid: POSTER_WIFI_SSID }, poster).wifiPassword, "poster");
  assert.equal(withPosterWifi({ ...empty, wifiPassword: "saved" }, poster).wifiPassword, "saved");
  assert.equal(withPosterWifi({ ...empty, wifiSsid: "New router" }, poster).wifiPassword, "");
  assert.equal(withPosterWifi(empty, null).wifiPassword, "");
});
