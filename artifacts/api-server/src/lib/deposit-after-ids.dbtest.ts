import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL. Razorpay is faked: no request leaves.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("no deposit before the IDs pass (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  Object.assign(process.env, { RAZORPAY_KEY_ID: "rzp_test_x", RAZORPAY_KEY_SECRET: "x" });
  const { ownTestDatabase } = await import("./dbtest-schema");
  const { pool } = await ownTestDatabase(url, "deposit_after_ids_test");
  const repo = await import("./deposit-repo");
  const { ensureGuestDocumentSlots } = await import("./guest-id-slots");
  assert.ok(await repo.ensureDepositsTable());
  await ensureGuestDocumentSlots();

  const express = (await import("express")).default;
  const router = (await import("../routes/deposit")).default;
  const server = express().use(express.json()).use(router).listen(0);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    String(input).startsWith("https://api.razorpay.com/") ? Response.json({ id: "order_1", amount: 250_000 }) : realFetch(input, init)) as typeof fetch;
  after(async () => {
    globalThis.fetch = realFetch;
    server.close();
    await pool.end();
  });

  test("a deposit order is refused until every guest's ID is verified", async () => {
    const booking = (await pool.query("INSERT INTO bookings (id, guest_name, guests, check_in, check_out, source, status) VALUES (gen_random_uuid(), 'Asha Sen', 2, current_date + 1, current_date + 2, 'direct', 'confirmed') RETURNING id")).rows[0].id;
    const { token } = (await repo.depositTokenFor(booking))!;
    const order = () => realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/deposit/order`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
    const addId = async (slot: number, name: string) => {
      const id = (await pool.query("INSERT INTO guest_documents (id, booking_id, guest_id, document_type, status) VALUES (gen_random_uuid(), $1, gen_random_uuid(), 'x', 'verified') RETURNING id", [booking])).rows[0].id;
      await pool.query("INSERT INTO guest_document_slots (document_id, booking_id, slot, guest_name, guest_age, id_type, side) VALUES ($1, $2, $3, $4, 'adult', 'passport', 'Photo page')", [id, booking, slot, name]);
    };

    assert.equal((await order()).status, 409);
    await addId(1, "Asha Sen");
    assert.equal((await order()).status, 409); // one of two guests is not enough
    await addId(2, "Ravi Sen");
    const paid = await order();
    assert.equal(paid.status, 200);
    assert.equal(((await paid.json()) as { orderId: string }).orderId, "order_1");
  });
}
