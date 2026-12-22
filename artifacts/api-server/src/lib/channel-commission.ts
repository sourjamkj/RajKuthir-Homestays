import { pool } from "@workspace/db";
import { logger } from "./logger";

/**
 * Fills in the channel's commission on upcoming Airbnb and MakeMyTrip stays that have none recorded
 * (Sourja, 21 Dec 2026). Those guests pay the channel the whole total, and the mail sync records what
 * reaches us as `received`, so the gap is the channel's fees and tax, not money the guest owes.
 * Booking.com is left out: it can be pay-at-property, so its gap may be a real balance.
 * Idempotent: only rows with no commission yet, so a parsed or hand-entered figure is never replaced.
 */
export async function backfillChannelCommission(): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE bookings
        SET commission_paise = gross_paise - received_paise
      WHERE source IN ('airbnb', 'makeMyTrip')
        AND status <> 'cancelled'
        AND check_out >= current_date
        AND commission_paise IS NULL
        AND received_paise > 0
        AND gross_paise > received_paise`,
  );
  if (rowCount) logger.info({ rows: rowCount }, "Filled in channel commission on upcoming stays");
  return rowCount ?? 0;
}
