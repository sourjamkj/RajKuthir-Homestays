import { pool } from "@workspace/db";
import { dropIds } from "./test-stay-rules";

/** Owner's test stays (test-stays.ts) are left out of everything that reaches people or blocks real nights. */
export const TEST_STAYS_SQL = `CREATE TABLE IF NOT EXISTS test_stays (
  booking_id uuid PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
)`;

export async function testStayIds(): Promise<Set<string>> {
  try {
    const { rows } = await pool.query<{ booking_id: string }>("SELECT booking_id FROM test_stays");
    return new Set(rows.map((row) => row.booking_id));
  } catch (error) {
    if ((error as { code?: string }).code === "42P01") return new Set(); // no table yet: nobody has made a test stay
    throw error;
  }
}

/** Leaves test stays out. Read after the bookings, so any stay seen already carries its mark. */
export async function withoutTestStays<T extends { id: string }>(rows: T[]): Promise<T[]> {
  if (!rows.length) return rows;
  const ids = await testStayIds();
  return dropIds(rows, ids);
}
