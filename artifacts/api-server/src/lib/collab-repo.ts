import { pool } from "@workspace/db";
import { logger } from "./logger";
import type { CouponKind } from "./coupon-rules";
import type { CollabOfferStatus, NormalizedCollabProposal } from "./collab-rules";

export const COLLABS_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS collab_offers (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel           text NOT NULL,
  sender_id         text NOT NULL,
  handle            text NOT NULL,
  followers         integer,
  avg_views         integer,
  insights_summary  text NOT NULL,
  proposed_kind     text NOT NULL,
  proposed_value    integer NOT NULL,
  min_nights        integer NOT NULL DEFAULT 2,
  max_nights        integer,
  max_guests        integer NOT NULL DEFAULT 4,
  allow_pets        boolean NOT NULL DEFAULT true,
  weekdays_only     boolean NOT NULL DEFAULT true,
  stay_from         text,
  stay_to           text,
  expires_on        text NOT NULL,
  deliverables_note text,
  rationale         text NOT NULL,
  status            text NOT NULL DEFAULT 'pending',
  coupon_id         uuid,
  coupon_code       text,
  offer_text        text,
  reviewed_by       text,
  reviewed_at       timestamptz,
  sent_at           timestamptz,
  send_error        text,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS collab_offers_status_idx ON collab_offers (status, created_at DESC);
CREATE TABLE IF NOT EXISTS collab_trace (
  id          serial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  channel     text NOT NULL,
  sender_ref  text NOT NULL,
  handle      text,
  event       text NOT NULL,
  detail      text NOT NULL
);
CREATE INDEX IF NOT EXISTS collab_trace_at_idx ON collab_trace (at DESC);
CREATE TABLE IF NOT EXISTS collab_negotiations (
  igsid           text PRIMARY KEY,
  channel         text NOT NULL DEFAULT 'instagram',
  state           text NOT NULL DEFAULT 'asking_handle',
  creator_handle  text,
  followers       integer,
  avg_views       integer,
  insights_summary text,
  content_theme   text,
  mentions_stay   boolean NOT NULL DEFAULT false,
  proposed_kind   text,
  proposed_value  integer,
  min_nights      integer,
  max_nights      integer,
  max_guests      integer,
  allow_pets      boolean,
  stay_from       text,
  stay_to         text,
  deliverables_note text,
  rationale       text,
  offer_id        uuid,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
`;

let migration: Promise<boolean> | null = null;

export function ensureCollabTables(): Promise<boolean> {
  if (!migration) {
    migration = pool.query(COLLABS_MIGRATION_SQL).then(
      () => true,
      () => {
        migration = null;
        return false;
      },
    );
  }
  return migration;
}

export type StoredCollabOffer = {
  id: string;
  channel: "whatsapp" | "instagram";
  senderId: string;
  handle: string;
  followers: number | null;
  avgViews: number | null;
  insightsSummary: string;
  proposedKind: CouponKind;
  proposedValue: number;
  minNights: number;
  maxNights: number | null;
  maxGuests: number;
  allowPets: boolean;
  weekdaysOnly: boolean;
  stayFrom: string | null;
  stayTo: string | null;
  expiresOn: string;
  deliverablesNote: string | null;
  rationale: string;
  status: CollabOfferStatus;
  couponId: string | null;
  couponCode: string | null;
  offerText: string | null;
  reviewedBy: string | null;
  reviewedAt: Date | null;
  sentAt: Date | null;
  sendError: string | null;
  createdAt: Date;
};

type DbRow = {
  id: string;
  channel: string;
  sender_id: string;
  handle: string;
  followers: number | null;
  avg_views: number | null;
  insights_summary: string;
  proposed_kind: string;
  proposed_value: number;
  min_nights: number;
  max_nights: number | null;
  max_guests: number;
  allow_pets: boolean;
  weekdays_only: boolean;
  stay_from: string | null;
  stay_to: string | null;
  expires_on: string;
  deliverables_note: string | null;
  rationale: string;
  status: string;
  coupon_id: string | null;
  coupon_code: string | null;
  offer_text: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  sent_at: Date | null;
  send_error: string | null;
  created_at: Date;
};

function mapRow(r: DbRow): StoredCollabOffer {
  return {
    id: r.id,
    channel: r.channel === "instagram" ? "instagram" : "whatsapp",
    senderId: r.sender_id,
    handle: r.handle,
    followers: r.followers,
    avgViews: r.avg_views,
    insightsSummary: r.insights_summary,
    proposedKind: (r.proposed_kind === "free" || r.proposed_kind === "nightly" ? r.proposed_kind : "percent") as CouponKind,
    proposedValue: r.proposed_value,
    minNights: r.min_nights,
    maxNights: r.max_nights,
    maxGuests: r.max_guests,
    allowPets: r.allow_pets,
    weekdaysOnly: r.weekdays_only,
    stayFrom: r.stay_from,
    stayTo: r.stay_to,
    expiresOn: r.expires_on,
    deliverablesNote: r.deliverables_note,
    rationale: r.rationale,
    status: r.status as CollabOfferStatus,
    couponId: r.coupon_id,
    couponCode: r.coupon_code,
    offerText: r.offer_text,
    reviewedBy: r.reviewed_by,
    reviewedAt: r.reviewed_at,
    sentAt: r.sent_at,
    sendError: r.send_error,
    createdAt: r.created_at,
  };
}

/** Creates a pending proposal unless this sender already has an open pending offer within 24h (returns existing). */
export async function createOrReusePendingCollabOffer(
  p: NormalizedCollabProposal,
): Promise<{ offer: StoredCollabOffer; created: boolean }> {
  await ensureCollabTables();
  const existing = await pool.query<DbRow>(
    `SELECT * FROM collab_offers
      WHERE channel = $1 AND sender_id = $2 AND status = 'pending'
        AND created_at > now() - interval '24 hours'
      ORDER BY created_at DESC LIMIT 1`,
    [p.channel, p.senderId],
  );
  if (existing.rows[0]) {
    return { offer: mapRow(existing.rows[0]), created: false };
  }
  const inserted = await pool.query<DbRow>(
    `INSERT INTO collab_offers (
       channel, sender_id, handle, followers, avg_views, insights_summary,
       proposed_kind, proposed_value, min_nights, max_nights, max_guests,
       allow_pets, weekdays_only, stay_from, stay_to, expires_on, deliverables_note, rationale
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
     RETURNING *`,
    [
      p.channel,
      p.senderId,
      p.handle,
      p.followers,
      p.avgViews,
      p.insightsSummary,
      p.proposedKind,
      p.proposedValue,
      p.minNights,
      p.maxNights,
      p.maxGuests,
      p.allowPets,
      p.weekdaysOnly,
      p.stayFrom,
      p.stayTo,
      p.expiresOn,
      p.deliverablesNote,
      p.rationale,
    ],
  );
  return { offer: mapRow(inserted.rows[0]!), created: true };
}

export async function getCollabOffer(id: string): Promise<StoredCollabOffer | null> {
  await ensureCollabTables();
  const { rows } = await pool.query<DbRow>(`SELECT * FROM collab_offers WHERE id = $1`, [id]);
  return rows[0] ? mapRow(rows[0]) : null;
}

export async function listCollabOffers(limit = 50): Promise<StoredCollabOffer[]> {
  await ensureCollabTables();
  const safe = Math.max(1, Math.min(100, Math.floor(limit)));
  const { rows } = await pool.query<DbRow>(`SELECT * FROM collab_offers ORDER BY created_at DESC LIMIT $1`, [safe]);
  return rows.map(mapRow);
}

/** The newest offer for one creator chat (Instagram igsid or WhatsApp number). */
export async function latestCollabOfferForSender(senderId: string): Promise<StoredCollabOffer | null> {
  await ensureCollabTables();
  const { rows } = await pool.query<DbRow>(`SELECT * FROM collab_offers WHERE sender_id = $1 ORDER BY created_at DESC LIMIT 1`, [senderId]);
  return rows[0] ? mapRow(rows[0]) : null;
}

/**
 * The creator's approved offer whose code is still valid (sent, or saved as a draft), newest first. Validity is
 * the code's own use-by date in the coupons table, as at checkout; once it has passed, a new card is allowed
 * (owner, 27 Dec 2026: "Only present a new approve or reject code once the previous one is already expired").
 */
export async function codedCollabOfferForSender(senderId: string, todayIst = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)): Promise<StoredCollabOffer | null> {
  await ensureCollabTables();
  const { rows } = await pool.query<DbRow>(
    `SELECT o.* FROM collab_offers o JOIN coupons c ON c.id = o.coupon_id
      WHERE o.sender_id = $1 AND o.status IN ('approved', 'sent', 'send_failed') AND (c.expires_on IS NULL OR c.expires_on >= $2::date)
      ORDER BY o.created_at DESC LIMIT 1`,
    [senderId, todayIst],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}

/** Single-use state transition: claims a `pending` offer once, atomically. */
export async function claimPendingCollabOffer(
  id: string,
  nextStatus: "approved" | "rejected",
  reviewedBy: string,
): Promise<StoredCollabOffer | null> {
  await ensureCollabTables();
  const { rows } = await pool.query<DbRow>(
    `UPDATE collab_offers
        SET status = $2, reviewed_by = $3, reviewed_at = now()
      WHERE id = $1 AND status = 'pending'
      RETURNING *`,
    [id, nextStatus, reviewedBy],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}

export async function markCollabCouponAndDelivery(
  id: string,
  patch: {
    status: "approved" | "sent" | "send_failed";
    couponId: string;
    couponCode: string;
    offerText: string;
    sendError?: string | null;
  },
): Promise<StoredCollabOffer | null> {
  await ensureCollabTables();
  const { rows } = await pool.query<DbRow>(
    `UPDATE collab_offers
        SET status = $2,
            coupon_id = $3,
            coupon_code = $4,
            offer_text = $5,
            sent_at = CASE WHEN $2 = 'sent' THEN now() ELSE sent_at END,
            send_error = $6
      WHERE id = $1
      RETURNING *`,
    [id, patch.status, patch.couponId, patch.couponCode, patch.offerText, patch.sendError ?? null],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}

/** route: which path answered a creator chat and why; engine: the offer engine's step; proposal: the owner's card;
 * analysis: the profile analysis sent to the owner. */
export type CollabTraceEvent = "route" | "engine" | "proposal" | "analysis";
export type CollabTrace = { at: Date; channel: string; senderRef: string; handle: string | null; event: CollabTraceEvent; detail: string };

/** Kept in the database (logs last 7 days) so a missed creator can be traced later. Never throws. */
export async function recordCollabTrace(t: Omit<CollabTrace, "at">): Promise<void> {
  try {
    if (!(await ensureCollabTables())) return;
    await pool.query(`INSERT INTO collab_trace (channel, sender_ref, handle, event, detail) VALUES ($1, $2, $3, $4, $5)`, [
      t.channel, t.senderRef, t.handle, t.event, t.detail.slice(0, t.event === "analysis" ? 1500 : 500),
    ]);
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : "unknown", event: t.event }, "Collab trace not recorded");
  }
}

export async function listCollabTrace(limit = 100): Promise<CollabTrace[]> {
  const { rows } = await pool.query<{ at: Date; channel: string; sender_ref: string; handle: string | null; event: CollabTraceEvent; detail: string }>(
    `SELECT at, channel, sender_ref, handle, event, detail FROM collab_trace ORDER BY at DESC, id DESC LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({ at: r.at, channel: r.channel, senderRef: r.sender_ref, handle: r.handle, event: r.event, detail: r.detail }));
}
