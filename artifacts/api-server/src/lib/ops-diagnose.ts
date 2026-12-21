import { pool } from "@workspace/db";

import { recentLogs } from "./log-tail";
import { holdReason } from "./ops-diagnose-rules";
import { templatesV2On } from "./templates-v2";
import { TAKEOVER_HELD_SQL } from "./notifications-repo";
import { waTakeoverHoldOn } from "./owner-settings-state";
import { sanitize } from "./ops-rules";
import { jobBeats, openIncidents, opsStatus } from "./ops-watch";
import { isWhatsappConfigured } from "./whatsapp-client";
import { guestApiSendingOn } from "./whatsapp-mode";

/**
 * Agent Ryan's diagnose readout: what the digest leaves out, so it can find a cause.
 * Read-only by construction (a READ ONLY transaction, SELECTs only). Operational
 * columns only: no phone numbers, message text, template variables, names, booking ids,
 * guest IDs or payment details.
 */
const outboxSql = (takeoverHold: boolean) => `SELECT m.id, m.kind::text AS kind, m.status::text AS status, m.attempts,
    m.send_after, m.last_attempt_at, m.claimed_until, m.paused_at IS NOT NULL AS paused,
    m.owner_edited_at IS NOT NULL AS owner_edited, m.delivery_status, m.error,
    m.to_phone <> '' AS has_phone,
    EXISTS (SELECT 1 FROM booking_message_pauses p WHERE p.booking_id = m.booking_id) AS booking_paused,
    EXISTS (SELECT 1 FROM outbox_circuit c WHERE c.open_until > now()
      AND (c.scope = 'global' OR c.scope = 'kind:' || m.kind::text)) AS circuit_open,
    (SELECT o.status::text FROM guest_onboarding o WHERE o.booking_id = m.booking_id LIMIT 1) AS onboarding,
    ${takeoverHold ? `(${TAKEOVER_HELD_SQL})` : "false"} AS takeover_held
  FROM whatsapp_messages m
  WHERE (m.status = 'pending' AND m.send_after < now())
     OR (m.status = 'failed' AND m.updated_at > now() - interval '48 hours')
     OR (m.status = 'draft' AND m.send_after < now() AND m.send_after > now() - interval '3 days')
  ORDER BY m.send_after LIMIT 25`;

const COUNTS_SQL = `SELECT status::text AS status, kind::text AS kind, count(*)::int AS n
  FROM whatsapp_messages WHERE created_at > now() - interval '7 days'
  GROUP BY 1, 2 ORDER BY 1, 2`;

const CIRCUITS_SQL = `SELECT scope, open_until FROM outbox_circuit WHERE open_until > now() ORDER BY scope`;

type Row = Record<string, unknown>;
const at = (v: unknown) => (v instanceof Date ? v : v ? new Date(String(v)) : null);

async function readOnly(): Promise<{ outbox: Row[]; counts: Row[]; circuits: Row[] } | { error: string }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const outbox = (await client.query(outboxSql(waTakeoverHoldOn()))).rows;
    const counts = (await client.query(COUNTS_SQL)).rows;
    const circuits = (await client.query(CIRCUITS_SQL)).rows;
    await client.query("COMMIT");
    return { outbox, counts, circuits };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    // Table and column names only; no row data reaches an error message here.
    return { error: error instanceof Error ? error.message.slice(0, 200) : "query failed" };
  } finally {
    client.release();
  }
}

export async function diagnose(now = new Date()) {
  const db = await readOnly();
  const outbox =
    "error" in db
      ? { error: db.error }
      : {
          circuitsOpen: db.circuits.map((c) => ({ scope: c["scope"], until: at(c["open_until"])?.toISOString() ?? null })),
          last7DaysByStatusAndKind: db.counts,
          needsAttention: db.outbox.map((r) => {
            const row = {
              id: String(r["id"]),
              kind: String(r["kind"]),
              status: String(r["status"]),
              attempts: Number(r["attempts"]),
              sendAfter: at(r["send_after"]),
              lastAttemptAt: at(r["last_attempt_at"]),
              claimedUntil: at(r["claimed_until"]),
              paused: Boolean(r["paused"]),
              ownerEdited: Boolean(r["owner_edited"]),
              deliveryStatus: (r["delivery_status"] as string | null) ?? null,
              error: (r["error"] as string | null) ?? null,
              hasPhone: Boolean(r["has_phone"]),
              bookingPaused: Boolean(r["booking_paused"]),
              circuitOpen: Boolean(r["circuit_open"]),
              takeoverHeld: Boolean(r["takeover_held"]),
              onboarding: (r["onboarding"] as string | null) ?? null,
            };
            const { error: _raw, ...safe } = row;
            return { ...safe, sendAfter: row.sendAfter?.toISOString() ?? null, why: holdReason(row, now, !templatesV2On()) };
          }),
        };
  return {
    checkedAt: now.toISOString(),
    commit: process.env["RAILWAY_GIT_COMMIT_SHA"] ?? null,
    status: opsStatus().body,
    whatsapp: { configured: isWhatsappConfigured(), guestApiSending: guestApiSendingOn() },
    jobs: jobBeats().map((j) => ({ ...j, lastError: j.lastError ? sanitize(j.lastError).slice(0, 300) : null })),
    incidents: openIncidents(),
    outbox,
    recent: recentLogs(200),
  };
}
