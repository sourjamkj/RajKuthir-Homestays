import { pool } from "@workspace/db";

import { logger } from "./logger";
import { listStoredCrmGuests } from "./guest-crm-sync";
import { verifiedGuestsLookup } from "./guest-id-slots.ts";
import { readNeedsYou } from "./needs-you-repo";
import { needsYouItems } from "./needs-you-rules";
import { staffContacts } from "./staff-wa";
import { ownerWhatsappNumber } from "./owner-settings-state";
import { withoutTestStays } from "./test-stay-filter";
import { phoneKey, type DeskChat, type DeskInput, type DeskReviewStay, type DeskStay } from "./desk-rules";

// One source that can't be read (a table not there yet) leaves its part empty instead of failing the page.
async function rows<T extends Record<string, unknown>>(sql: string, params: unknown[], what: string): Promise<T[]> {
  try {
    return (await pool.query<T>(sql, params)).rows;
  } catch (error) {
    logger.warn({ err: error, what }, "Front desk: could not read one source");
    return [];
  }
}

const DEPOSIT_PAID = `EXISTS (SELECT 1 FROM booking_security_deposits d JOIN security_deposit_payments p ON p.deposit_id = d.id
                              WHERE d.booking_id = b.id AND p.status = 'captured')`;

/** Everything the Front desk is built from. `today` is YYYY-MM-DD in India. */
export async function readDesk(today: string): Promise<DeskInput> {
  const [guests, stays, waChats, igChats, needs, reviewStays, verifiedGuests] = await Promise.all([
    listStoredCrmGuests().catch((error) => {
      logger.warn({ err: error }, "Front desk: could not read the guest list");
      return [];
    }),
    rows<DeskStay>(
      `SELECT b.id, b.reference, b.guest_name AS name, b.guest_phone AS phone, b.source::text AS source,
              b.check_in::text AS "checkIn", b.check_out::text AS "checkOut", b.guests,
              (SELECT count(*)::int FROM guest_documents g WHERE g.booking_id = b.id AND g.deleted_at IS NULL AND g.status = 'verified') AS "verifiedDocs",
              ${DEPOSIT_PAID} AS "depositPaid"
         FROM bookings b
        WHERE b.status = 'confirmed' AND b.check_out >= $1::date
        ORDER BY b.check_in LIMIT 300`,
      [today],
      "stays",
    ),
    rows<{ id: string; name: string | null; lastText: string | null; lastAt: Date; direction: string }>(
      `SELECT c.phone AS id,
              COALESCE(c.contact_name, (SELECT i.payload->>'profile_name' FROM wa_inbound_messages i
                                         WHERE i.phone = c.phone AND i.direction = 'inbound' AND i.payload ? 'profile_name'
                                         ORDER BY i.created_at DESC LIMIT 1)) AS name,
              m.body_text AS "lastText", m.created_at AS "lastAt", m.direction
         FROM wa_conversations c
         JOIN LATERAL (SELECT body_text, created_at, direction FROM wa_inbound_messages
                        WHERE phone = c.phone ORDER BY created_at DESC LIMIT 1) m ON true
        WHERE m.created_at > now() - interval '60 days'`,
      [],
      "WhatsApp chats",
    ),
    rows<{ id: string; name: string | null; lastText: string | null; lastAt: Date; direction: string }>(
      `SELECT c.igsid AS id, COALESCE(c.display_name, c.username) AS name,
              m.body_text AS "lastText", m.created_at AS "lastAt", m.direction
         FROM ig_conversations c
         JOIN LATERAL (SELECT body_text, created_at, direction FROM ig_messages
                        WHERE igsid = c.igsid ORDER BY created_at DESC LIMIT 1) m ON true
        WHERE m.created_at > now() - interval '60 days'`,
      [],
      "Instagram chats",
    ),
    readNeedsYou(today).then(needsYouItems).catch((error) => {
      logger.warn({ err: error }, "Front desk: could not read Needs you");
      return [];
    }),
    // Review pending: checked-out stays from the last 90 days with their Google review and review ask.
    rows<DeskReviewStay & { askSentAt: Date | null }>(
      `SELECT b.id, b.guest_name AS name, b.guest_phone AS phone, b.check_out::text AS "checkOut",
              EXISTS (SELECT 1 FROM google_reviews r WHERE r.matched_booking_id = b.id) AS reviewed,
              m.status::text AS "askStatus", m.sent_at AS "askSentAt", m.delivery_status AS "askDelivery"
         FROM bookings b
         LEFT JOIN whatsapp_messages m ON m.booking_id = b.id AND m.kind = 'review_request'
        WHERE b.status = 'confirmed' AND b.guest_phone IS NOT NULL
          AND b.check_out <= $1::date AND b.check_out >= $1::date - 90`,
      [today],
      "review asks",
    ).then(withoutTestStays),
    verifiedGuestsLookup(),
  ]);

  const chat = (channel: DeskChat["channel"]) => (r: { id: string; name: string | null; lastText: string | null; lastAt: Date; direction: string }): DeskChat => ({
    channel,
    id: r.id,
    name: r.name,
    lastText: r.lastText,
    lastAt: new Date(r.lastAt).toISOString(),
    // WhatsApp stores a guest's message as "inbound", Instagram as "in".
    fromGuest: r.direction === "inbound" || r.direction === "in",
  });

  return {
    today,
    now: new Date().toISOString(),
    guests: guests.map((g) => ({
      contactKey: g.contactKey,
      phone: g.phone,
      whatsappPhone: g.whatsappPhone,
      igsid: g.igsid,
      igHandle: g.igHandle,
      fullName: g.fullName,
      category: g.category,
      sources: g.sources,
      lastSeenAt: g.lastSeenAt,
    })),
    stays: stays.map((s) => ({ ...s, verifiedDocs: verifiedGuests(s.id, s.verifiedDocs) })),
    chats: [...waChats.map(chat("whatsapp")), ...igChats.map(chat("instagram"))],
    needsYou: needs,
    staffPhones: staffContacts().map((s) => s.phone),
    // The owner's own number (test bookings) is never a guest to ask for a review.
    reviewStays: reviewStays
      .filter((s) => phoneKey(s.phone) !== phoneKey(ownerWhatsappNumber()))
      .map((s) => ({ ...s, askSentAt: s.askSentAt ? new Date(s.askSentAt).toISOString() : null })),
  };
}
