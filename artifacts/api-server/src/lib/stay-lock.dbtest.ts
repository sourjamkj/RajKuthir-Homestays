import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL. WhatsApp is faked: nothing is sent.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("stay page lock (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  const own = new URL(url);
  own.pathname = "/stay_lock_test";
  process.env["DATABASE_URL"] = own.toString();
  Object.assign(process.env, { WHATSAPP_ENABLED: "true", WHATSAPP_ACCESS_TOKEN: "x", WHATSAPP_PHONE_NUMBER_ID: "1" });

  const { drizzle } = await import("drizzle-orm/node-postgres");
  const admin = drizzle(url);
  await admin.execute("DROP DATABASE IF EXISTS stay_lock_test");
  await admin.execute("CREATE DATABASE stay_lock_test");
  await admin.$client.end();

  const { pool } = await import("@workspace/db");
  await pool.query("CREATE TABLE bookings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guest_name text, guest_phone text, reference text, check_in date, check_out date, status text, guests int, source text, external_ref text)");
  await pool.query("CREATE TABLE app_settings (key text PRIMARY KEY, value jsonb, updated_at timestamptz DEFAULT now())");
  const repo = await import("./deposit-repo");
  assert.ok(await repo.ensureDepositsTable());
  
  // Meta's send API, faked: the buttons that would have gone out.
  let buttons: { to: string; url: string }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).startsWith("https://graph.facebook.com/")) return realFetch(input, init);
    const sent = JSON.parse(String(init?.body));
    buttons.push({ to: sent.to, url: sent.interactive.action.parameters.url });
    return Response.json({ messages: [{ id: `wamid.${buttons.length}` }] });
  }) as typeof fetch;
  const { answerStayTap, openingLink } = await import("./stay-lock");

  const express = (await import("express")).default;
  const cookies = (await import("cookie-parser")).default;
  const server = express().use(cookies()).use(express.json()).use((await import("../routes/deposit")).default).listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  after(async () => {
    globalThis.fetch = realFetch;
    server.close();
    await pool.end();
  });

  /** One phone: keeps its own cookie. */
  const phone = () => {
    let cookie = "";
    return async (path: string, body: object) => {
      const res = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify(body) });
      cookie = res.headers.get("set-cookie")?.split(";")[0] ?? cookie;
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
  };

  let bookingId = "";
  let token = "";
  beforeEach(async () => {
    buttons = [];
    await pool.query("DELETE FROM bookings");
    const { rows } = await pool.query<{ id: string }>(
      "INSERT INTO bookings (guest_name, guest_phone, reference, check_in, check_out, status, guests, source) VALUES ('Asha Rao', '+91 98300 11111', 'RK-1ABC', (now() AT TIME ZONE 'Asia/Kolkata')::date - 1, (now() AT TIME ZONE 'Asia/Kolkata')::date + 1, 'confirmed', 2, 'direct') RETURNING id",
    );
    bookingId = rows[0]!.id;
    assert.ok((await repo.recordOutsideDepositPayment(bookingId, "pay_AbCdEf123456", true)).ok);
    token = (await repo.depositTokenFor(bookingId))!.token;
  });

  const right = { reference: "rk 1abc", phone: "098300 11111" };
  const stay = async (on: ReturnType<typeof phone>) => (await on("/deposit/view", { token })).body["stay"];
  const keyOf = (url: string) => new URL(url).searchParams.get("key");

  test("the link alone shows nothing; the booking's own WhatsApp gets a button that opens one phone", async () => {
    const guest = phone();
    const first = (await guest("/deposit/view", { token })).body;
    assert.equal(first["locked"], true);
    assert.equal(first["stay"], null);
    assert.equal(first["reference"], null, "the link doesn't give the booking ID away");

    assert.equal(await answerStayTap("919830022222", "Open my stay page"), false, "another number gets no button");
    assert.equal(await answerStayTap("919830011111", "Hi, what time is breakfast?"), false);
    assert.equal(buttons.length, 0);

    assert.equal(await answerStayTap("919830011111", "Open my stay page"), true);
    assert.equal(buttons[0]!.to, "919830011111");
    const key = keyOf(buttons[0]!.url);
    assert.equal((await guest("/deposit/unlock", { token, key })).status, 200);
    const open = (await guest("/deposit/view", { token })).body;
    assert.ok(open["stay"].contacts.length);
    assert.equal(open["locked"], false);
    assert.equal(open["reference"], "RK-1ABC");

    // Forwarded, with or without the used button.
    const friend = phone();
    assert.equal(await stay(friend), null);
    assert.equal((await friend("/deposit/unlock", { token, key })).status, 403);
    assert.equal(await stay(friend), null);
  });

  test("the booking ID and mobile together open it without the tap", async () => {
    const guest = phone();
    for (const wrong of [{}, { ...right, phone: "9830022222" }, { ...right, reference: "RK-2ABC" }, { reference: "RK-1ABC" }]) {
      assert.equal((await guest("/deposit/unlock", { token, ...wrong })).status, 403);
    }
    assert.equal(await stay(guest), null);
    assert.equal((await guest("/deposit/unlock", { token, ...right })).status, 200);
    assert.ok(await stay(guest));
    assert.equal(await stay(phone()), null, "only on that phone");

    // A booking with no number on file can't be opened by its ID alone.
    await pool.query("UPDATE bookings SET guest_phone = NULL");
    assert.equal((await phone()("/deposit/unlock", { token, ...right })).status, 403);
  });

  test("the owner's link opens one phone; an expired or another stay's key opens none", async () => {
    const guest = phone();
    const key = keyOf(await openingLink(bookingId, token));
    assert.equal((await guest("/deposit/unlock", { token, key })).status, 200);
    assert.ok(await stay(guest));

    const late = keyOf(await openingLink(bookingId, token));
    await pool.query("UPDATE stay_keys SET expires_at = now() - interval '1 minute'");
    assert.equal((await phone()("/deposit/unlock", { token, key: late })).status, 403);

    const { rows } = await pool.query("INSERT INTO bookings (guest_name, status) VALUES ('B', 'confirmed') RETURNING id");
    const other = keyOf(await openingLink(rows[0].id, "x"));
    assert.equal((await phone()("/deposit/unlock", { token, key: other })).status, 403);
  });

  test("an unpaid deposit keeps it closed, and the tap's button carries no key", async () => {
    await pool.query("DELETE FROM security_deposit_payments");
    const guest = phone();
    assert.equal((await guest("/deposit/unlock", { token, ...right })).status, 404);
    assert.equal((await guest("/deposit/view", { token })).body["locked"], false);
    assert.equal(await answerStayTap("919830011111", "Open my stay page"), true);
    assert.equal(keyOf(buttons[0]!.url), null);
  });
}
