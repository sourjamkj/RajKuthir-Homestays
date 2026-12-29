import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL. Razorpay is faked: no request leaves.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("part refund of a deposit (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  const own = new URL(url);
  own.pathname = "/deposit_part_refund_test";
  const token = "test-token-that-is-long-enough";
  Object.assign(process.env, { DATABASE_URL: own.toString(), RYAN_TOKEN: token, RAZORPAY_KEY_ID: "rzp_test_x", RAZORPAY_KEY_SECRET: "x" });
  delete process.env["WHATSAPP_ENABLED"];

  const { drizzle } = await import("drizzle-orm/node-postgres");
  const admin = drizzle(url);
  await admin.execute("DROP DATABASE IF EXISTS deposit_part_refund_test");
  await admin.execute("CREATE DATABASE deposit_part_refund_test");
  await admin.$client.end();

  const { pool } = await import("@workspace/db");
  await pool.query("CREATE TABLE bookings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guest_name text, reference text, check_in date, check_out date, status text)");
  const repo = await import("./deposit-repo");
  assert.ok(await repo.ensureDepositsTable());

  const express = (await import("express")).default;
  const router = (await import("../routes/deposit")).default;
  const server = express().use(express.json()).use(router).listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  type Refund = { id: string; amount: number; status: string; receipt?: string };
  let onRazorpay: Refund[] = [];
  let sent: { amount: number; notes: { note: string } }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).startsWith("https://api.razorpay.com/")) return realFetch(input, init);
    if (init?.method !== "POST") return Response.json({ items: onRazorpay });
    const body = JSON.parse(String(init.body));
    sent.push(body);
    return Response.json({ id: `rfnd_${sent.length}`, amount: body.amount, status: "processed", receipt: body.receipt });
  }) as typeof fetch;
  after(async () => {
    globalThis.fetch = realFetch;
    server.close();
    await pool.end();
  });

  let bookingId = "";
  beforeEach(async () => {
    onRazorpay = [];
    sent = [];
    await pool.query("DELETE FROM bookings");
    const { rows } = await pool.query<{ id: string }>(
      "INSERT INTO bookings (guest_name, reference, check_in, check_out, status) VALUES ('Asha Rao', 'RK-1', '2026-12-05', '2026-12-06', 'confirmed') RETURNING id",
    );
    bookingId = rows[0]!.id;
    assert.ok((await repo.recordOutsideDepositPayment(bookingId, "pay_AbCdEf123456", true)).ok);
  });

  const part = async (body: Record<string, unknown>, auth = token) => {
    const res = await fetch(`${base}/ops/deposits/refund/partial`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth}` },
      body: JSON.stringify({ bookingId, ...body }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const live = async () =>
    (await pool.query("SELECT amount_paise, deduction_paise, deduction_note, method, status FROM security_deposit_refunds WHERE status <> 'failed'")).rows;

  test("refunds the rest once, keeps the reason, and queues no ₹2,500 notice", async () => {
    const out = await part({ deductRupees: 1600, deductReason: "Broken vase" });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body["refundPaise"], 90_000);
    assert.equal((await part({ deductRupees: 1600, deductReason: "Broken vase" })).status, 409);
    assert.deepEqual(sent.map((s) => s.amount), [90_000]);
    assert.match(sent[0]!.notes.note, /Broken vase/);
    assert.deepEqual(await live(), [{ amount_paise: 90_000, deduction_paise: 160_000, deduction_note: "Broken vase", method: "razorpay", status: "processed" }]);
    assert.equal(await repo.depositRefundNotice(bookingId), null);
  });

  test("a different refund already on Razorpay stops it; the matching deduction records that one", async () => {
    onRazorpay = [{ id: "rfnd_dash", amount: 90_000, status: "processed" }];
    const wrong = await part({ deductRupees: 1000, deductReason: "Vase" });
    assert.equal(wrong.status, 409);
    assert.match(String(wrong.body["error"]), /₹900 refunded.*deduction of ₹1,600/);
    assert.deepEqual(await live(), []);
    const right = await part({ deductRupees: 1600, deductReason: "Vase" });
    assert.equal(right.body["alreadyRefunded"], 1);
    assert.deepEqual(sent, []);
  });

  test("already paid back by the owner: recorded only, Razorpay never called, no notice", async () => {
    const out = await part({ deductRupees: 500, deductReason: "Vase", outside: true });
    assert.equal(out.body["refundPaise"], 200_000);
    assert.deepEqual(sent, []);
    assert.deepEqual(await live(), [{ amount_paise: 200_000, deduction_paise: 50_000, deduction_note: "Vase", method: "manual", status: "processed" }]);
    assert.equal(await repo.allowManualRefundNotice(bookingId), false);
  });

  test("refuses no token, no deduction, no reason, or the whole deposit", async () => {
    assert.equal((await part({ deductRupees: 500, deductReason: "Vase" }, "wrong")).status, 404);
    for (const body of [{}, { deductRupees: 0, deductReason: "x" }, { deductRupees: 500 }, { deductRupees: 2500, deductReason: "x" }]) {
      assert.equal((await part(body)).status, 400, JSON.stringify(body));
    }
    assert.deepEqual(await live(), []);
  });

  test("the notice quotes the bank's transaction number and start time once Razorpay has them", async () => {
    const [claim] = await repo.claimDepositRefunds(bookingId);
    await repo.finishDepositRefund(claim!.id, "rfnd_full", "processed");
    await repo.saveRefundDetails({ id: "rfnd_full", amount: 250_000, status: "processed", created_at: 1798092000, acquirer_data: { rrn: null } });
    assert.equal((await repo.depositRefundNotice(bookingId))?.waiting, true);
    assert.deepEqual(await repo.refundsWithoutRrn(), ["rfnd_full"]);
    await repo.saveRefundDetails({ id: "rfnd_full", amount: 250_000, status: "processed", created_at: 1798092000, acquirer_data: { rrn: "123456789012" } });
    assert.deepEqual(await repo.depositRefundNotice(bookingId), { params: ["2,500", "123456789012", "24 Dec 2026, 11:30 am"], waiting: false });
    assert.deepEqual(await repo.refundsWithoutRrn(), []);
  });
}
