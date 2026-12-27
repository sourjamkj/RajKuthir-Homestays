import { test, after } from "node:test";
import assert from "node:assert/strict";

// Needs a real Postgres (CI starts one). Skipped without TEST_DATABASE_URL.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("ops watch double bookings (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  const { ownTestDatabase } = await import("./dbtest-schema");
  const { pool } = await ownTestDatabase(url, "ops_watch_test");
  const { TEST_STAYS_SQL } = await import("./test-stay-filter");
  const { overlappingStays } = await import("./ops-watch");
  const { auditCalendar } = await import("./calendar-repo");
  await pool.query(TEST_STAYS_SQL);
  after(() => pool.end());

  const stay = async (checkIn: string, checkOut: string) => (await pool.query<{ id: string }>(
    "INSERT INTO bookings (source, status, check_in, check_out, guest_name, guests) VALUES ('direct', 'confirmed', $1, $2, 'Asha Roy', 2) RETURNING id",
    [checkIn, checkOut],
  )).rows[0]!.id;

  test("a test stay over a real stay is no double booking; two real stays are", async () => {
    await stay("2099-01-10", "2099-01-13");
    const trial = await stay("2099-01-11", "2099-01-12");
    assert.equal((await overlappingStays()).length, 1, "unmarked, it is an overlap");
    await pool.query("INSERT INTO test_stays (booking_id) VALUES ($1)", [trial]);
    assert.deepEqual(await overlappingStays(), []);
    await stay("2099-01-12", "2099-01-14");
    assert.equal((await overlappingStays()).length, 1);
  });

  test("a test stay does not explain a night an OTA shows as closed", async () => {
    await pool.query("INSERT INTO calendar_events (source, status, title, start_date, end_date) VALUES ('makeMyTrip', 'confirmed', 'Not Available', '2099-02-01', '2099-02-02')");
    const trial = await stay("2099-02-01", "2099-02-02");
    assert.equal((await auditCalendar()).issues.size, 0, "a real stay explains it");
    await pool.query("INSERT INTO test_stays (booking_id) VALUES ($1)", [trial]);
    assert.deepEqual([...(await auditCalendar()).issues.values()], ["no_booking"]);
  });
}
