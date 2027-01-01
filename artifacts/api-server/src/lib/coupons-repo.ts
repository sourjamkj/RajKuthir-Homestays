import { postsList } from "./collab-stay-rules";
import { sql } from "drizzle-orm";
import { db, pool } from "@workspace/db";

import { logger } from "./logger";
import { newCode, type Coupon, type CouponKind, type NewCouponInput } from "./coupon-rules";

/**
 * Storage for collaborator coupon codes: two tables of their own, created at
 * boot (additive, idempotent), so payment_requests and every query on it are untouched.
 */
export const COUPONS_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS coupons (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code          text NOT NULL UNIQUE,
  label         text NOT NULL,
  kind          text NOT NULL,
  value         integer NOT NULL DEFAULT 0,
  min_nights    integer NOT NULL DEFAULT 2,
  max_nights    integer,
  max_guests    integer,
  allow_pets    boolean NOT NULL DEFAULT false,
  weekdays_only boolean NOT NULL DEFAULT false,
  stay_from     date,
  stay_to       date,
  hermes_allowed boolean NOT NULL DEFAULT false,
  max_uses      integer NOT NULL DEFAULT 1,
  expires_on    date,
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS coupon_redemptions (
  payment_request_id uuid PRIMARY KEY REFERENCES payment_requests(id) ON DELETE CASCADE,
  coupon_id          uuid NOT NULL REFERENCES coupons(id),
  list_total_paise   integer NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS coupon_redemptions_coupon_idx ON coupon_redemptions (coupon_id);
ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS deliverables_done_at timestamptz;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS cafe_dinner boolean NOT NULL DEFAULT true;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS deliverables text;
`;

let migration: Promise<boolean> | null = null;

export function ensureCouponTables(): Promise<boolean> {
  if (!migration) {
    migration = pool.query(COUPONS_MIGRATION_SQL).then(
      () => true,
      (error: unknown) => {
        logger.error({ err: error }, "Could not create coupon tables");
        migration = null;
        return false;
      },
    );
  }
  return migration;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

type Row = {
  id: string; code: string; label: string; kind: string; value: number;
  min_nights: number; max_nights: number | null; max_guests: number | null;
  allow_pets: boolean; weekdays_only: boolean; stay_from: string | null; stay_to: string | null;
  hermes_allowed: boolean; max_uses: number; expires_on: string | null; active: boolean; cafe_dinner: boolean;
};

const toCoupon = (r: Row): Coupon => ({
  id: r.id, code: r.code, label: r.label, kind: r.kind as CouponKind, value: r.value,
  minNights: r.min_nights, maxNights: r.max_nights, maxGuests: r.max_guests,
  allowPets: r.allow_pets, weekdaysOnly: r.weekdays_only, stayFrom: r.stay_from, stayTo: r.stay_to,
  hermesAllowed: r.hermes_allowed, maxUses: r.max_uses, expiresOn: r.expires_on, active: r.active, cafeDinner: r.cafe_dinner,
});

// Dates come back as 'YYYY-MM-DD' text so they compare with the stay's ISO dates.
const COLUMNS = sql.raw(
  "id, code, label, kind, value, min_nights, max_nights, max_guests, allow_pets, weekdays_only, to_char(stay_from,'YYYY-MM-DD') AS stay_from, to_char(stay_to,'YYYY-MM-DD') AS stay_to, hermes_allowed, max_uses, to_char(expires_on,'YYYY-MM-DD') AS expires_on, active, cafe_dinner",
);

export async function findCoupon(executor: Executor, code: string): Promise<Coupon | null> {
  const result = await executor.execute(sql`SELECT ${COLUMNS} FROM coupons WHERE code = ${code}`);
  const row = (result.rows as Row[])[0];
  return row ? toCoupon(row) : null;
}

export async function findCouponById(executor: Executor, id: string): Promise<Coupon | null> {
  const result = await executor.execute(sql`SELECT ${COLUMNS} FROM coupons WHERE id = ${id}`);
  const row = (result.rows as Row[])[0];
  return row ? toCoupon(row) : null;
}

/**
 * Uses still open. Call inside the startHold advisory lock (the one every /book/start takes),
 * so two guests cannot both take the last use. A hold that expired or was released frees its use.
 */
export async function usesLeft(executor: Executor, coupon: Coupon): Promise<number> {
  const result = await executor.execute(sql`
    SELECT count(*)::int AS used
    FROM coupon_redemptions c JOIN payment_requests p ON p.id = c.payment_request_id
    WHERE c.coupon_id = ${coupon.id}
      AND (p.status IN ('submitted', 'confirmed') OR (p.status = 'awaiting_payment' AND p.hold_expires_at > now()))`);
  return coupon.maxUses - ((result.rows as { used: number }[])[0]?.used ?? 0);
}

export async function recordRedemption(executor: Executor, input: { paymentRequestId: string; couponId: string; listTotalPaise: number }): Promise<void> {
  await executor.execute(sql`
    INSERT INTO coupon_redemptions (payment_request_id, coupon_id, list_total_paise)
    VALUES (${input.paymentRequestId}, ${input.couponId}, ${input.listTotalPaise})`);
}

export async function createCoupon(input: NewCouponInput): Promise<Coupon> {
  const result = await db.execute(sql`
    INSERT INTO coupons (code, label, kind, value, min_nights, max_nights, max_guests, allow_pets, weekdays_only, stay_from, stay_to, hermes_allowed, max_uses, expires_on, cafe_dinner)
    VALUES (${newCode()}, ${input.label}, ${input.kind}, ${input.value}, ${input.minNights}, ${input.maxNights}, ${input.maxGuests}, ${input.allowPets}, ${input.weekdaysOnly},
            ${input.stayFrom}, ${input.stayTo}, ${input.hermesAllowed}, ${input.maxUses}, ${input.expiresOn}, ${input.cafeDinner})
    RETURNING id`);
  const id = (result.rows as { id: string }[])[0]!.id;
  const found = await db.execute(sql`SELECT ${COLUMNS} FROM coupons WHERE id = ${id}`);
  return toCoupon((found.rows as Row[])[0]!);
}

export async function setCouponActive(id: string, active: boolean): Promise<void> {
  await db.execute(sql`UPDATE coupons SET active = ${active} WHERE id = ${id}`);
}

/** The free Cafe Soi dinner for stays on this code. A booked stay follows it too, until its check-in notes go out (notifications.ts). */
export async function setCouponDinner(id: string, cafeDinner: boolean): Promise<void> {
  await db.execute(sql`UPDATE coupons SET cafe_dinner = ${cafeDinner} WHERE id = ${id}`);
}

export type CouponListing = Coupon & { used: number; references: string[]; deliverablesReceived: boolean; posts: string[] };

/** Every code with how many live or confirmed uses it has and the booking references. */
export async function listCoupons(): Promise<CouponListing[]> {
  const result = await db.execute(sql`
    SELECT ${COLUMNS}, deliverables,
      (SELECT count(*)::int FROM coupon_redemptions r JOIN payment_requests p ON p.id = r.payment_request_id
        WHERE r.coupon_id = coupons.id AND p.status IN ('submitted', 'confirmed', 'awaiting_payment')) AS used,
      coalesce((SELECT array_agg(p.reference ORDER BY r.created_at) FROM coupon_redemptions r JOIN payment_requests p ON p.id = r.payment_request_id
        WHERE r.coupon_id = coupons.id), '{}') AS refs,
      EXISTS (SELECT 1 FROM coupon_redemptions r WHERE r.coupon_id = coupons.id AND r.deliverables_done_at IS NOT NULL) AS received
    FROM coupons ORDER BY created_at DESC`);
  return Promise.all((result.rows as (Row & { used: number; refs: string[]; received: boolean; deliverables: string | null })[]).map(async (r) => ({
    ...toCoupon(r), used: r.used, references: r.refs, deliverablesReceived: r.received, posts: postsList(r.deliverables ?? (await offerPosts(r.id))),
  })));
}

/** The code a hold was priced with, if any. */
export async function redemptionFor(
  executor: Executor,
  paymentRequestId: string,
): Promise<{ code: string; label: string; listTotalPaise: number } | null> {
  const result = await executor.execute(sql`
    SELECT c.code, c.label, r.list_total_paise
    FROM coupon_redemptions r JOIN coupons c ON c.id = r.coupon_id
    WHERE r.payment_request_id = ${paymentRequestId}`);
  const row = (result.rows as { code: string; label: string; list_total_paise: number }[])[0];
  return row ? { code: row.code, label: row.label, listTotalPaise: row.list_total_paise } : null;
}

export type CollabStay = { couponId: string; code: string; free: boolean; cafeDinner: boolean; deliverablesNote: string | null; deliverablesDone: boolean };

/** The collab code a confirmed booking was paid with (by its RK- reference), or null for every other stay. */
export async function collabStayOf(reference: string | null): Promise<CollabStay | null> {
  if (!reference || !(await ensureCouponTables())) return null;
  const { rows } = await pool.query<{ coupon_id: string; code: string; free: boolean; dinner: boolean; deliverables: string | null; done: boolean }>(
    `SELECT c.id AS coupon_id, c.code, c.kind = 'free' AS free, c.cafe_dinner AS dinner, c.deliverables, r.deliverables_done_at IS NOT NULL AS done
     FROM coupon_redemptions r JOIN payment_requests p ON p.id = r.payment_request_id JOIN coupons c ON c.id = r.coupon_id
     WHERE p.reference = $1 AND p.status = 'confirmed' LIMIT 1`,
    [reference],
  );
  const row = rows[0];
  if (!row) return null;
  // The agreed posts: the owner's list on the code, else the creator's approved offer, else none (standard list).
  const note = row.deliverables ?? (await offerPosts(row.coupon_id));
  return { couponId: row.coupon_id, code: row.code, free: row.free, cafeDinner: row.dinner, deliverablesNote: note, deliverablesDone: row.done };
}

const offerPosts = (couponId: string): Promise<string | null> =>
  pool
    .query<{ deliverables_note: string | null }>("SELECT deliverables_note FROM collab_offers WHERE coupon_id = $1 AND deliverables_note IS NOT NULL LIMIT 1", [couponId])
    .then((r) => r.rows[0]?.deliverables_note ?? null, () => null);

/** The owner's agreed posts for a code; null goes back to the offer's or the standard list. */
export async function setCouponPosts(id: string, deliverables: string | null): Promise<void> {
  await db.execute(sql`UPDATE coupons SET deliverables = ${deliverables} WHERE id = ${id}`);
}

/** The owner has the creator's posts: stops the reminders for every stay on this code. */
export async function markDeliverablesReceived(couponId: string): Promise<void> {
  await pool.query("UPDATE coupon_redemptions SET deliverables_done_at = coalesce(deliverables_done_at, now()) WHERE coupon_id = $1", [couponId]);
}
