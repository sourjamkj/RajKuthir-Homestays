import { test, after } from "node:test";
import assert from "node:assert/strict";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("needs you follows the recorded values (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  const own = new URL(url);
  own.pathname = "/needs_you_test";
  process.env["DATABASE_URL"] = own.toString();
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const admin = drizzle(url);
  await admin.execute("DROP DATABASE IF EXISTS needs_you_test");
  await admin.execute("CREATE DATABASE needs_you_test");
  await admin.$client.end();

  const { pool } = await import("@workspace/db");
  after(() => pool.end());
  await pool.query(`
    CREATE TABLE bookings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), reference text, guest_name text, guest_phone text, check_in date, check_out date,
      guests int, source text, gross_paise int, received_paise int, status text);
    CREATE TABLE guest_documents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), booking_id uuid, status text, deleted_at timestamptz, created_at timestamptz DEFAULT now());
  `);
  const { ensureDepositsTable, recordOutsideDepositPayment } = await import("./deposit-repo");
  const { ensureDepositClaimsTable } = await import("./deposit-claim");
  const { ensureGuestDocumentSlots } = await import("./guest-id-slots.ts");
  const { readNeedsYou } = await import("./needs-you-repo");
  const { needsYouItems } = await import("./needs-you-rules");
  assert.ok(await ensureDepositsTable());
  await ensureDepositClaimsTable();
  assert.ok(await ensureGuestDocumentSlots());

  test("a deposit recorded any other way settles its claim, and two sides of one ID are one guest", async () => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO bookings (reference, guest_name, guest_phone, check_in, check_out, guests, source, gross_paise, received_paise, status)
       VALUES ('RK-1', 'Asha Rao', '9000000001', '2026-12-05', '2026-12-07', 2, 'website', 700000, 700000, 'confirmed') RETURNING id`,
    );
    const id = rows[0]!.id;
    await pool.query("INSERT INTO deposit_claims (booking_id, wa_id, phone, reason) VALUES ($1, 'w1', '919000000001', 'test')", [id]);
    for (const side of ["front", "back"]) {
      const doc = await pool.query<{ id: string }>("INSERT INTO guest_documents (booking_id, status) VALUES ($1, 'verified') RETURNING id", [id]);
      await pool.query(
        "INSERT INTO guest_document_slots (document_id, booking_id, slot, guest_name, guest_age, id_type, side) VALUES ($1, $2, 1, 'Asha Rao', 'adult', 'aadhaar', $3)",
        [doc.rows[0]!.id, id, side],
      );
    }
    const titles = async (today: string) => needsYouItems(await readNeedsYou(today)).map((i) => i.title);
    assert.deepEqual(await titles("2026-12-05"), ["Deposit claimed, not yet confirmed", "IDs 1 of 2 verified"]);

    assert.ok((await recordOutsideDepositPayment(id, "upi-ref-1", false)).ok);
    assert.deepEqual(await titles("2026-12-05"), ["IDs 1 of 2 verified"]);
    assert.deepEqual(await titles("2026-12-06"), ["IDs 1 of 2 verified"], "still open on the second day");
    assert.deepEqual(await titles("2026-12-08"), ["Deposit refund due"]);
  });
}
