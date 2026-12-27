import { pool } from "@workspace/db";
import { hermesRates, type HermesCounts } from "./hermes-metrics-rules";

/** Read-only. Counts only, no guest text or contact details. */
export async function hermesMetrics(days: number) {
  const since = `now() - make_interval(days => $1::int)`;
  const one = async (sql: string): Promise<number> => Number((await pool.query(sql, [days])).rows[0]?.n ?? 0);
  const safe = (sql: string) => one(sql).catch(() => 0); // a table that does not exist yet counts as zero
  const counts: HermesCounts = {
    guests: await safe(`SELECT count(DISTINCT phone) AS n FROM wa_inbound_messages WHERE direction = 'inbound' AND created_at > ${since}`),
    handoffs: await safe(`SELECT count(DISTINCT phone) AS n FROM wa_handoff_tickets WHERE channel <> 'knowledge' AND created_at > ${since}`),
    quotes: await safe(`SELECT count(*) AS n FROM enquiries WHERE quote_sent_at > ${since}`),
    advancePaid: await safe(`SELECT count(*) AS n FROM enquiries WHERE quote_sent_at > ${since} AND advance_paid_at IS NOT NULL`),
    converted: await safe(`SELECT count(*) AS n FROM enquiries WHERE quote_sent_at > ${since} AND converted_booking_id IS NOT NULL`),
    quoteMatches: await safe(`SELECT count(*) AS n FROM enquiries e JOIN bookings b ON b.id = e.converted_booking_id
      WHERE e.quote_sent_at > ${since} AND b.gross_paise = e.quoted_total_paise`),
  };
  return { days, ...counts, ...hermesRates(counts) };
}
