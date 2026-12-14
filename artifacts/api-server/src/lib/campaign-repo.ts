import { pool } from "@workspace/db";

import { logger } from "./logger";
import { ensureGuestCrmTable } from "./guest-crm-sync";
import { sendTemplate, toWhatsappNumber } from "./whatsapp-client";
import {
  campaignAudience,
  inSendingHours,
  paramsFor,
  renderBody,
  type Audience,
  type AudienceContact,
  type CampaignInput,
} from "./campaign-rules";

/**
 * WhatsApp campaigns: a draft the owner writes, an audience worked out from
 * the guest list, and one row per guest once the owner presses Send. The
 * sender drains those rows in small batches during the day; it never adds a
 * guest, and it checks each guest's choice again just before sending.
 */
const DDL = `
CREATE TABLE IF NOT EXISTS wa_campaigns (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL,
  template_name text NOT NULL,
  language_code text NOT NULL DEFAULT 'en',
  body          text NOT NULL,
  params        jsonb NOT NULL DEFAULT '[]'::jsonb,
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sending','sent','cancelled')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  approved_at   timestamptz,
  finished_at   timestamptz
);
CREATE TABLE IF NOT EXISTS wa_campaign_recipients (
  id            bigserial PRIMARY KEY,
  campaign_id   uuid NOT NULL REFERENCES wa_campaigns(id) ON DELETE CASCADE,
  phone         text NOT NULL,
  first_name    text NOT NULL,
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','sent','failed','skipped')),
  wa_message_id text,
  error         text,
  attempted_at  timestamptz,
  UNIQUE (campaign_id, phone)
);
CREATE INDEX IF NOT EXISTS wa_campaign_recipients_queue_idx ON wa_campaign_recipients (status, campaign_id);
`;

export async function ensureCampaignTables(): Promise<void> {
  await pool.query(DDL);
}

export function campaignsEnabled(): boolean {
  return process.env["WHATSAPP_CAMPAIGNS"]?.trim().toLowerCase() === "on";
}

/** Every contact with what the audience rules need. */
export async function loadAudience(): Promise<Audience> {
  await ensureGuestCrmTable();
  const { rows } = await pool.query<{
    phone: string;
    marketing_opt_out: boolean;
    marketing_consent_at: Date | null;
    marketing_consent_source: string | null;
    category: string | null;
    name: string | null;
    sources: string[] | null;
  }>(
    `SELECT gc.phone, gc.marketing_opt_out, gc.marketing_consent_at, gc.marketing_consent_source,
            cg.category,
            COALESCE(NULLIF(cg.full_name, ''), b.guest_name) AS name,
            b.sources
       FROM guest_contacts gc
       LEFT JOIN LATERAL (
         SELECT category, full_name FROM crm_guests WHERE phone = gc.phone LIMIT 1
       ) cg ON true
       LEFT JOIN LATERAL (
         SELECT (array_agg(guest_name ORDER BY check_in DESC))[1] AS guest_name,
                array_agg(DISTINCT source::text) AS sources
           FROM bookings
          WHERE right(regexp_replace(COALESCE(guest_phone, ''), '\\D', '', 'g'), 10) = gc.phone
       ) b ON true
      ORDER BY gc.phone`,
  );
  const contacts: AudienceContact[] = rows.map((r) => ({
    phone: r.phone,
    name: r.name,
    marketingOptOut: r.marketing_opt_out,
    marketingConsentAt: r.marketing_consent_at ? r.marketing_consent_at.toISOString() : null,
    marketingConsentSource: r.marketing_consent_source,
    category: r.category,
    bookingSources: (r.sources ?? []).filter(Boolean),
  }));
  return campaignAudience(contacts);
}

export type CampaignRow = {
  id: string;
  name: string;
  templateName: string;
  languageCode: string;
  body: string;
  params: string[];
  status: "draft" | "sending" | "sent" | "cancelled";
  createdAt: string;
  approvedAt: string | null;
  finishedAt: string | null;
  counts: { queued: number; sent: number; failed: number; skipped: number };
};

const SELECT_CAMPAIGN = `
  SELECT c.*,
         count(r.id) FILTER (WHERE r.status IN ('queued','sending'))::int AS queued,
         count(r.id) FILTER (WHERE r.status = 'sent')::int AS sent,
         count(r.id) FILTER (WHERE r.status = 'failed')::int AS failed,
         count(r.id) FILTER (WHERE r.status = 'skipped')::int AS skipped
    FROM wa_campaigns c
    LEFT JOIN wa_campaign_recipients r ON r.campaign_id = c.id`;

type RawCampaign = {
  id: string;
  name: string;
  template_name: string;
  language_code: string;
  body: string;
  params: unknown;
  status: CampaignRow["status"];
  created_at: Date;
  approved_at: Date | null;
  finished_at: Date | null;
  queued: number;
  sent: number;
  failed: number;
  skipped: number;
};

function toRow(r: RawCampaign): CampaignRow {
  return {
    id: r.id,
    name: r.name,
    templateName: r.template_name,
    languageCode: r.language_code,
    body: r.body,
    params: Array.isArray(r.params) ? r.params.map(String) : [],
    status: r.status,
    createdAt: r.created_at.toISOString(),
    approvedAt: r.approved_at ? r.approved_at.toISOString() : null,
    finishedAt: r.finished_at ? r.finished_at.toISOString() : null,
    counts: { queued: r.queued, sent: r.sent, failed: r.failed, skipped: r.skipped },
  };
}

export async function listCampaigns(): Promise<CampaignRow[]> {
  const { rows } = await pool.query<RawCampaign>(`${SELECT_CAMPAIGN} GROUP BY c.id ORDER BY c.created_at DESC LIMIT 50`);
  return rows.map(toRow);
}

export async function getCampaign(id: string): Promise<CampaignRow | null> {
  const { rows } = await pool.query<RawCampaign>(`${SELECT_CAMPAIGN} WHERE c.id = $1 GROUP BY c.id`, [id]);
  return rows[0] ? toRow(rows[0]) : null;
}

export async function createCampaign(input: CampaignInput): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO wa_campaigns (name, template_name, language_code, body, params)
     VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING id`,
    [input.name, input.templateName, input.languageCode, input.body, JSON.stringify(input.params)],
  );
  return rows[0]!.id;
}

export async function deleteDraft(id: string): Promise<boolean> {
  const { rowCount } = await pool.query(`DELETE FROM wa_campaigns WHERE id = $1 AND status = 'draft'`, [id]);
  return (rowCount ?? 0) > 0;
}

export type StartOutcome =
  | { ok: true; recipients: number }
  | { ok: false; reason: "not_draft" | "audience_changed" | "empty"; recipients?: number };

/**
 * The owner's Send. The audience is worked out again and must still be the
 * size the owner saw, so a press never reaches more guests than were shown.
 */
export async function startCampaign(id: string, expectedRecipients: number): Promise<StartOutcome> {
  const audience = await loadAudience();
  const count = audience.recipients.length;
  if (count === 0) return { ok: false, reason: "empty", recipients: 0 };
  if (count !== expectedRecipients) return { ok: false, reason: "audience_changed", recipients: count };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rowCount } = await client.query(
      `UPDATE wa_campaigns SET status = 'sending', approved_at = now() WHERE id = $1 AND status = 'draft'`,
      [id],
    );
    if (!rowCount) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "not_draft" };
    }
    await client.query(
      `INSERT INTO wa_campaign_recipients (campaign_id, phone, first_name)
       SELECT $1, x.phone, x.first_name
         FROM jsonb_to_recordset($2::jsonb) AS x(phone text, first_name text)
       ON CONFLICT (campaign_id, phone) DO NOTHING`,
      [id, JSON.stringify(audience.recipients.map((r) => ({ phone: r.phone, first_name: r.firstName })))],
    );
    await client.query("COMMIT");
    return { ok: true, recipients: count };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Stops a campaign: guests not yet sent to are skipped. */
export async function cancelCampaign(id: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE wa_campaigns SET status = 'cancelled', finished_at = now() WHERE id = $1 AND status IN ('draft','sending')`,
    [id],
  );
  if (!rowCount) return false;
  await pool.query(
    `UPDATE wa_campaign_recipients SET status = 'skipped', error = 'Campaign stopped' WHERE campaign_id = $1 AND status = 'queued'`,
    [id],
  );
  return true;
}

export type BatchResult = { attempted: number; sent: number; failed: number; skipped: number };

type Send = typeof sendTemplate;

/**
 * Sends up to `limit` queued messages of campaigns the owner started. Each
 * guest's choice is read again first: anyone who opted out or sent STOP
 * since the press is skipped. An unclear answer from Meta is not retried,
 * because a retry could reach the guest twice.
 */
export async function sendCampaignBatch(now = new Date(), limit = 20, send: Send = sendTemplate): Promise<BatchResult> {
  const result: BatchResult = { attempted: 0, sent: 0, failed: 0, skipped: 0 };
  await pool.query(
    `UPDATE wa_campaign_recipients
        SET status = 'failed', error = 'The server restarted while sending; not retried so the guest is not messaged twice'
      WHERE status = 'sending' AND attempted_at < now() - interval '10 minutes'`,
  );
  if (inSendingHours(now)) {
    const { rows } = await pool.query<{
      id: string;
      phone: string;
      first_name: string;
      template_name: string;
      language_code: string;
      body: string;
      params: unknown;
      opted_out: boolean | null;
      consent_source: string | null;
    }>(
      `WITH picked AS (
         SELECT r.id FROM wa_campaign_recipients r
           JOIN wa_campaigns c ON c.id = r.campaign_id AND c.status = 'sending'
          WHERE r.status = 'queued'
          ORDER BY r.id
          LIMIT $1
          FOR UPDATE OF r SKIP LOCKED
       )
       UPDATE wa_campaign_recipients r SET status = 'sending', attempted_at = now()
         FROM picked, wa_campaigns c
        WHERE r.id = picked.id AND c.id = r.campaign_id
       RETURNING r.id, r.phone, r.first_name, c.template_name, c.language_code, c.body, c.params,
                 (SELECT marketing_opt_out FROM guest_contacts WHERE phone = r.phone) AS opted_out,
                 (SELECT marketing_consent_source FROM guest_contacts WHERE phone = r.phone) AS consent_source`,
      [limit],
    );
    for (const row of rows) {
      result.attempted += 1;
      if (row.opted_out !== false || row.consent_source !== "owner") {
        await pool.query(`UPDATE wa_campaign_recipients SET status = 'skipped', error = 'Opted out before sending' WHERE id = $1`, [row.id]);
        result.skipped += 1;
        continue;
      }
      const to = toWhatsappNumber(row.phone);
      if (!to) {
        await pool.query(`UPDATE wa_campaign_recipients SET status = 'skipped', error = 'Not a WhatsApp number' WHERE id = $1`, [row.id]);
        result.skipped += 1;
        continue;
      }
      const params = paramsFor(Array.isArray(row.params) ? row.params.map(String) : [], row.first_name);
      const sent = await send({
        to,
        templateName: row.template_name,
        languageCode: row.language_code,
        params,
        preview: renderBody(row.body, params),
      }).catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : "Send failed", retryable: false }));
      if (sent.ok) {
        await pool.query(`UPDATE wa_campaign_recipients SET status = 'sent', wa_message_id = $2, error = NULL WHERE id = $1`, [row.id, sent.providerMessageId]);
        result.sent += 1;
      } else {
        await pool.query(`UPDATE wa_campaign_recipients SET status = 'failed', error = $2 WHERE id = $1`, [row.id, sent.error.slice(0, 300)]);
        result.failed += 1;
      }
    }
  }
  await pool.query(
    `UPDATE wa_campaigns c SET status = 'sent', finished_at = now()
      WHERE c.status = 'sending'
        AND NOT EXISTS (SELECT 1 FROM wa_campaign_recipients r WHERE r.campaign_id = c.id AND r.status IN ('queued','sending'))`,
  );
  return result;
}

export async function failedRecipients(id: string): Promise<Array<{ phone: string; firstName: string; status: string; error: string | null }>> {
  const { rows } = await pool.query<{ phone: string; first_name: string; status: string; error: string | null }>(
    `SELECT phone, first_name, status, error FROM wa_campaign_recipients
      WHERE campaign_id = $1 AND status IN ('failed','skipped') ORDER BY id LIMIT 100`,
    [id],
  );
  return rows.map((r) => ({ phone: r.phone, firstName: r.first_name, status: r.status, error: r.error }));
}

let started = false;

/** Drains started campaigns once a minute. Off unless WHATSAPP_CAMPAIGNS=on. */
export function startCampaignCron(): void {
  if (started) return;
  started = true;
  if (!campaignsEnabled()) {
    logger.info("WhatsApp campaigns are off (WHATSAPP_CAMPAIGNS is not 'on'); nothing will be sent");
    return;
  }
  setInterval(() => {
    void sendCampaignBatch()
      .then((r) => {
        if (r.attempted) logger.info(r, "WhatsApp campaign batch sent");
      })
      .catch((error) => logger.warn({ err: error }, "WhatsApp campaign batch failed"));
  }, 60_000);
}
