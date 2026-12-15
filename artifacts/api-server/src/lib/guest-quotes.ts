import { pool } from "@workspace/db";
import { logger } from "./logger";
import { guestKeyFromPhone } from "./guest-requests-rules.ts";
import {
  isRepeatQuote,
  partyFromQuoteText,
  type QuoteChannel,
  type QuoteParty,
  type QuoteRecord,
  type QuoteSender,
} from "./guest-quotes-rules.ts";

/**
 * Every quote a guest was sent, whichever way it went (owner's quote, Hermes in chat, a reply from the
 * console or Telegram, a Book & Pay hold), so the guest file shows it. Before this, only an enquiry's
 * own quote showed, and a price Hermes gave in chat left no trace.
 */
const MIGRATION = `
CREATE TABLE IF NOT EXISTS guest_quotes (
  id             serial PRIMARY KEY,
  guest_key      text NOT NULL,
  channel        text NOT NULL,
  sent_by        text NOT NULL,
  check_in       date,
  check_out      date,
  adults         integer,
  children       integer,
  pets           integer,
  total_paise    integer NOT NULL,
  advance_paise  integer NOT NULL,
  enquiry_id     uuid,
  sent_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS guest_quotes_key_idx ON guest_quotes (guest_key, sent_at DESC);
`;

// Enquiries quoted before this log existed, and website holds (not logged as they happen). Idempotent.
const BACKFILL = `
INSERT INTO guest_quotes (guest_key, channel, sent_by, check_in, check_out, adults, children, pets, total_paise, advance_paise, enquiry_id, sent_at)
SELECT 'p:' || right(regexp_replace(e.phone, '\\D', '', 'g'), 10),
       CASE WHEN p.id IS NULL THEN 'whatsapp' ELSE 'book_pay' END,
       CASE WHEN p.id IS NULL THEN 'owner' ELSE 'website' END,
       e.check_in, e.check_out, e.adults, e.children, e.pets,
       e.quoted_total_paise, COALESCE(e.quoted_advance_paise, 0), e.id, e.quote_sent_at
  FROM enquiries e
  LEFT JOIN LATERAL (SELECT id FROM payment_requests WHERE enquiry_id = e.id LIMIT 1) p ON true
 WHERE e.quote_sent_at IS NOT NULL AND e.quoted_total_paise IS NOT NULL
   AND length(regexp_replace(e.phone, '\\D', '', 'g')) >= 10
   AND NOT EXISTS (SELECT 1 FROM guest_quotes g WHERE g.enquiry_id = e.id)
`;

let ready: Promise<void> | null = null;
function ensure(): Promise<void> {
  ready ??= (async () => {
    await pool.query(MIGRATION);
    try {
      const { rowCount } = await pool.query(BACKFILL);
      if (rowCount) logger.info({ added: rowCount }, "Guest quote log filled from earlier enquiry quotes");
    } catch (error) {
      logger.warn({ err: error }, "Could not fill the guest quote log from enquiries");
    }
  })().catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}

export type GuestQuote = QuoteParty & {
  totalPaise: number;
  advancePaise: number;
  channel: QuoteChannel;
  sentBy: QuoteSender;
  sentAt: Date;
};

export async function listGuestQuotes(guestKey: string, limit = 5): Promise<GuestQuote[]> {
  await ensure();
  const { rows } = await pool.query<GuestQuote>(
    `SELECT check_in::text AS "checkIn", check_out::text AS "checkOut", COALESCE(adults, 0) AS adults,
            COALESCE(children, 0) AS children, COALESCE(pets, 0) AS pets, total_paise AS "totalPaise",
            advance_paise AS "advancePaise", channel, sent_by AS "sentBy", sent_at AS "sentAt"
       FROM guest_quotes WHERE guest_key = $1 ORDER BY sent_at DESC LIMIT $2`,
    [guestKey, limit],
  );
  return rows;
}

/** Records one quote. Never throws: a send that already went out must not fail over its log line. */
export async function recordGuestQuote(input: QuoteParty & {
  guestKey: string | null;
  channel: QuoteChannel;
  sentBy: QuoteSender;
  totalPaise: number;
  advancePaise: number;
  enquiryId?: string | null;
  sentAt?: Date;
}): Promise<void> {
  if (!input.guestKey) return;
  try {
    const next: QuoteRecord = { ...input, sentAt: input.sentAt ?? new Date() };
    const [last] = await listGuestQuotes(input.guestKey, 1);
    if (isRepeatQuote(last ? { ...last, sentAt: new Date(last.sentAt) } : null, next)) return;
    await pool.query(
      `INSERT INTO guest_quotes (guest_key, channel, sent_by, check_in, check_out, adults, children, pets, total_paise, advance_paise, enquiry_id, sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [input.guestKey, input.channel, input.sentBy, next.checkIn, next.checkOut, next.adults, next.children, next.pets,
        next.totalPaise, next.advancePaise, input.enquiryId ?? null, next.sentAt],
    );
    logger.info({ channel: input.channel, sentBy: input.sentBy }, "Guest quote recorded");
  } catch (error) {
    logger.warn({ err: error }, "Could not record a guest quote");
  }
}

/**
 * A WhatsApp message that carried a quote (the Book & Pay link): priced again at list price, as the
 * link itself is, and logged. Messages without the link are left alone.
 */
export async function recordQuoteFromText(phone: string, text: string, sentBy: QuoteSender): Promise<void> {
  const party = partyFromQuoteText(text);
  if (!party) return;
  try {
    // Loaded late: routes/book imports half the server.
    const { priceCheck } = await import("../routes/book");
    const priced = await priceCheck(party, 0);
    if (!priced.available || priced.totalPaise === undefined || priced.advancePaise === undefined) return;
    await recordGuestQuote({
      ...party,
      guestKey: guestKeyFromPhone(phone),
      channel: "whatsapp",
      sentBy,
      totalPaise: priced.totalPaise,
      advancePaise: priced.advancePaise,
    });
  } catch (error) {
    logger.warn({ err: error }, "Could not read the quote in a sent WhatsApp message");
  }
}

/** An Instagram account joined to a mobile number: its quotes move onto that guest's file. */
export async function moveGuestQuotes(fromKey: string, toKey: string): Promise<void> {
  await ensure();
  await pool.query(`UPDATE guest_quotes SET guest_key = $2 WHERE guest_key = $1`, [fromKey, toKey]);
}
