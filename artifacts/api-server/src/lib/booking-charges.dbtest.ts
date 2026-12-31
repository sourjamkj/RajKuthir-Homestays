import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL. WhatsApp is off: nothing is sent.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("extra charges (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  delete process.env["WHATSAPP_ENABLED"];
  Object.assign(process.env, { BALANCE_REMINDERS: "on", RAJ_KUTHIR_UPI_ID: "test@upi", RAJ_KUTHIR_UPI_NAME: "Test" });
  const { ownTestDatabase } = await import("./dbtest-schema");
  const { pool } = await ownTestDatabase(url, "booking_charges_test");
  after(() => pool.end());
  await (await import("./booking-extension-repo")).ensureBookingExtensionsTable();
  await (await import("./guest-payments-repo")).ensureGuestPaymentsTable();
  await (await import("./stay-change-repo")).ensureStayChangesTable();
  await (await import("./deposit-repo")).ensureDepositsTable();
  await (await import("./book-pay-migrate")).ensureBookPayTables();
  await (await import("./cashfree-migrate")).ensureCashfreeTables();
  await (await import("./wa-webhook")).ensureWaInboundTables();

  const charges = await import("./booking-charges-repo");
  const invoices = await import("./invoices");
  const payments = await import("./guest-payments-repo");

  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const book = async (phone: string) =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO bookings (id, reference, source, status, guest_name, guest_phone, check_in, check_out, guests, pets, gross_paise, received_paise)
         VALUES (gen_random_uuid(), 'RK-' || substr(md5(random()::text), 1, 8), 'direct', 'confirmed', 'Test Guest', $1, $2::date, $2::date + 2, 2, 0, 700000, 0) RETURNING id`,
        [phone, today],
      )
    ).rows[0]!.id;
  const balance = async (id: string) => {
    const out = await invoices.confirmationBalance(id);
    assert.ok(out.ok);
    return out.balancePaise;
  };

  const { buildGuestMcpServer } = await import("./mcp-guest");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await buildGuestMcpServer().connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  const ask = async (args: Record<string, string>) => {
    const out = (await client.callTool({ name: "get_my_dues", arguments: args })) as { content: { text: string }[] };
    return JSON.parse(out.content[0]!.text);
  };
  const inbound = (waId: string, phone: string) =>
    pool.query("INSERT INTO wa_inbound_messages (wa_id, phone, direction, payload) VALUES ($1, $2, 'inbound', '{}')", [waId, phone]);

  test("a charge moves the total, the balance, the PDF and Hermes's answer together, and sends nothing", async () => {
    const id = await book("+91 90000 00001");
    await payments.recordOwnerPayment(id, null, { amountPaise: 700000, method: "upi", reference: null, paidOn: today });
    assert.equal(await balance(id), 0);

    const added = await charges.changeCharge(id, null, { label: "Late check-out", amountPaise: 30000 });
    assert.ok(added.ok);
    assert.ok((await charges.changeCharge(id, null, { label: "Extra bedding", amountPaise: 40000 })).ok);
    assert.equal(await balance(id), 70000);
    assert.ok((await charges.changeCharge(id, added.charge.id, { label: "Late check-out (2 pm)", amountPaise: 35000 })).ok);
    assert.equal(await balance(id), 75000);

    const built = await invoices.buildConfirmation(id);
    assert.ok(built.ok);
    writeFileSync("/tmp/charges-confirmation.pdf", built.invoice.pdf);

    await inbound("wamid.one", "919000000001");
    const answer = await ask({ messageId: "wamid.one" });
    assert.equal(answer.matched, true);
    assert.equal(answer.total, "₹7,750");
    assert.equal(answer.balance, "₹750");
    assert.deepEqual(answer.lines.map((l: { what: string }) => l.what).slice(1), ["Late check-out (2 pm)", "Extra bedding"]);
    assert.match(answer.payPage, /\/deposit\/.+\?pay=balance$/);

    const { scheduleForBooking } = await import("./notifications");
    const { db, bookings } = await import("@workspace/db");
    const { eq } = await import("drizzle-orm");
    const [row] = await db.select().from(bookings).where(eq(bookings.id, id));
    await scheduleForBooking(row!);
    const queued = await pool.query("SELECT 1 FROM whatsapp_messages WHERE booking_id = $1 AND kind = 'balance_due'", [id]);
    assert.equal(queued.rowCount, 0, "no balance reminder for a charge alone");

    assert.ok((await charges.changeCharge(id, added.charge.id, null)).ok);
    assert.equal(await balance(id), 40000);
    assert.equal((await charges.changeCharge(id, added.charge.id, null)).ok, false);
  });

  test("six charges and five payments still make a confirmation", async () => {
    const id = await book("+91 90000 00009");
    for (let i = 1; i <= 6; i += 1) assert.ok((await charges.changeCharge(id, null, { label: `Charge number ${i} with a fairly long description`, amountPaise: 10000 })).ok);
    assert.equal((await charges.changeCharge(id, null, { label: "seventh", amountPaise: 100 })).ok, false);
    for (let i = 1; i <= 5; i += 1) await payments.recordOwnerPayment(id, null, { amountPaise: 100000, method: "upi", reference: null, paidOn: today });
    const built = await invoices.buildConfirmation(id);
    assert.ok(built.ok);
    writeFileSync("/tmp/charges-full.pdf", built.invoice.pdf);
  });

  test("no figures for an unknown number, two bookings, or Instagram; the owner is alerted", async () => {
    await book("9000000002");
    await book("+919000000002");
    await inbound("wamid.two", "919000000002");
    await inbound("wamid.none", "919000000003");
    for (const args of [{ messageId: "wamid.two" }, { messageId: "wamid.none" }, { igsid: "123456" }] as Record<string, string>[]) {
      const answer = await ask(args);
      assert.equal(answer.matched, false);
      assert.ok(!JSON.stringify(answer).includes("₹"));
    }
    const alerts = await pool.query("SELECT 1 FROM owner_alerts WHERE title = 'A guest is asking about their dues'");
    assert.equal(alerts.rowCount, 3);
  });
}
