/**
 * Autonomous collab negotiation service.
 *
 * Drives the per-conversation negotiation state machine:
 *   asking_handle   → ask for Instagram handle
 *   asking_insights → ask for Insights screenshot
 *   negotiating_dates → ask for dates, check availability via quote_stay
 *   negotiating_rate → propose offer within ceilings
 *   proposed        → submitted to owner for Approve tap on Telegram
 *   approved        → owner approved, offer sent
 *   handed_off      → handed to owner manually
 *
 * Hermes negotiates using guest tools (quote_stay) and only comes to the
 * owner for final Approve/Reject on Telegram. No terms are shared with the
 * creator until Approve is tapped.
 *
 * Never throws — failures fall back to handing the conversation to the owner.
 */
import { pool } from "@workspace/db";
import { logger } from "./logger";
import {
  buildProposalInput,
  collabAskHandle,
  collabAskInsights,
  collabAskDates,
  collabCheckingDates,
  collabNegotiatingRate,
  collabAwaitingOwner,
  collabHandOff,
  initialCollabEntry,
  collabNegotiateStep,
  type CollabEntry,
} from "./collab-negotiation-rules";
import { proposeCollabDeal } from "./collab-service";
import { collabCeilings } from "./owner-settings-state";
import { getPeaks } from "./rates-repo";
import { addDaysIso } from "./collab-rules";
import { sendOwnerTelegramMessage } from "./telegram-owner";
import { type IgEvent } from "./ig-rules";
import { type IgMediaAnalysis } from "./ig-multimodal-rules";

const NEGOTIATION_SQL = `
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
  proposed_check_in text,
  proposed_check_out text,
  proposed_nights   integer,
  proposed_party    integer,
  proposed_kind     text,
  proposed_value    integer,
  offer_id          uuid,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
-- collab-repo.ts creates this table first with a narrower shape, so the CREATE above can be a no-op in production.
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS proposed_check_in text;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS proposed_check_out text;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS proposed_nights integer;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS proposed_party integer;
`;

let migrated = false;

async function ensureTables(): Promise<void> {
  if (migrated) return;
  await pool.query(NEGOTIATION_SQL);
  migrated = true;
}

function rowToEntry(row: any): CollabEntry {
  return {
    igsid: row.igsid,
    channel: row.channel as "instagram" | "whatsapp",
    state: row.state as CollabEntry["state"],
    creatorHandle: row.creator_handle,
    followers: row.followers,
    avgViews: row.avg_views,
    insightsSummary: row.insights_summary,
    contentTheme: row.content_theme,
    mentionsStay: row.mentions_stay,
    proposedCheckIn: row.proposed_check_in,
    proposedCheckOut: row.proposed_check_out,
    proposedNights: row.proposed_nights,
    proposedParty: row.proposed_party,
    proposedKind: row.proposed_kind,
    proposedValue: row.proposed_value,
    offerId: row.offer_id,
    rationale: row.rationale,
    updatedAt: row.updated_at?.toISOString() ?? new Date().toISOString(),
  };
}

function entryToRow(entry: CollabEntry): any {
  return {
    igsid: entry.igsid,
    channel: entry.channel,
    state: entry.state,
    creator_handle: entry.creatorHandle,
    followers: entry.followers,
    avg_views: entry.avgViews,
    insights_summary: entry.insightsSummary,
    content_theme: entry.contentTheme,
    mentions_stay: entry.mentionsStay,
    proposed_check_in: entry.proposedCheckIn,
    proposed_check_out: entry.proposedCheckOut,
    proposed_nights: entry.proposedNights,
    proposed_party: entry.proposedParty,
    proposed_kind: entry.proposedKind,
    proposed_value: entry.proposedValue,
    offer_id: entry.offerId,
    updated_at: new Date(),
  };
}

export async function getOrCreateCollabEntry(
  igsid: string,
  channel: "instagram" | "whatsapp",
): Promise<CollabEntry> {
  await ensureTables();
  const { rows } = await pool.query<CollabEntry & { updated_at: Date }>(
    `SELECT * FROM collab_negotiations WHERE igsid = $1`,
    [igsid],
  );
  if (rows[0]) return rowToEntry(rows[0]);

  const entry = initialCollabEntry(igsid, channel);
  await pool.query(
    `INSERT INTO collab_negotiations (igsid, channel, state, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (igsid) DO NOTHING`,
    [entry.igsid, entry.channel, entry.state],
  );
  return entry;
}

export async function saveCollabEntry(entry: CollabEntry): Promise<void> {
  await ensureTables();
  await pool.query(
    `UPDATE collab_negotiations
     SET channel = $2, state = $3, creator_handle = $4, followers = $5, avg_views = $6,
         insights_summary = $7, content_theme = $8, mentions_stay = $9,
         proposed_check_in = $10, proposed_check_out = $11,
         proposed_nights = $12, proposed_party = $13,
         proposed_kind = $14, proposed_value = $15,
         offer_id = $16, updated_at = now()
     WHERE igsid = $1`,
    [
      entry.igsid, entry.channel, entry.state, entry.creatorHandle, entry.followers,
      entry.avgViews, entry.insightsSummary, entry.contentTheme, entry.mentionsStay,
      entry.proposedCheckIn, entry.proposedCheckOut, entry.proposedNights,
      entry.proposedParty, entry.proposedKind, entry.proposedValue, entry.offerId,
    ],
  );
}

/**
 * Run one negotiation step for a conversation.
 * Returns the reply text to send (or null if nothing to send) and whether
 * a proposal was submitted (owner approval needed).
 */
export async function runCollabNegotiationStep(
  igsid: string,
  channel: "instagram" | "whatsapp",
  events: IgEvent[],
  mediaAnalysis: IgMediaAnalysis | null,
  quoteResult: { available: boolean; checkIn: string; checkOut: string; nights: number; totalPaise: number; advancePaise: number; nextFree?: string[] } | null,
): Promise<{ reply: string | null; submitted: boolean }> {
  const entry = await getOrCreateCollabEntry(igsid, channel);
  if (entry.state === "proposed" || entry.state === "approved" || entry.state === "handed_off") {
    return { reply: null, submitted: false };
  }

  const { next, reply, submitProposal } = collabNegotiateStep(entry, events, mediaAnalysis, quoteResult);

  if (submitProposal) {
    const proposalInput = buildProposalInput(next, collabCeilings());
    if (!proposalInput) {
      // Can't propose without handle + insights; hand off to owner
      await saveCollabEntry({ ...next, state: "handed_off" });
      return { reply: collabHandOff(next.creatorHandle ?? ""), submitted: false };
    }

    const peaks = await getPeaks().catch(() => []);
    const today = new Date().toISOString().slice(0, 10);
    const result = await proposeCollabDeal({
      channel: proposalInput.channel,
      senderRef: entry.igsid,
      handle: proposalInput.handle,
      followers: proposalInput.followers,
      avgViews: proposalInput.avgViews,
      insightsSummary: proposalInput.insightsSummary,
      proposedKind: proposalInput.proposedKind,
      proposedValue: proposalInput.proposedValue,
      preferredCheckIn: proposalInput.preferredCheckIn,
      preferredCheckOut: proposalInput.preferredCheckOut,
      minNights: proposalInput.minNights,
      maxNights: proposalInput.maxNights,
      maxGuests: proposalInput.maxGuests,
      allowPets: proposalInput.allowPets,
      deliverablesNote: proposalInput.deliverablesNote,
      rationale: proposalInput.rationale,
    });

    if (result.submitted && result.offerId) {
      await saveCollabEntry({
        ...next,
        state: "awaiting_owner_approval",
        offerId: result.offerId,
        rationale: proposalInput.rationale,
      });
      return { reply: collabAwaitingOwner(next.creatorHandle ?? ""), submitted: true };
    }

    // Proposal failed validation; hand off to owner
    await saveCollabEntry({ ...next, state: "handed_off" });
    return { reply: collabHandOff(next.creatorHandle ?? ""), submitted: false };
  }

  await saveCollabEntry(next);
  return { reply, submitted: false };
}

/** Mark a collab entry as approved (owner tapped Approve on Telegram). */
export async function markCollabEntryApproved(
  igsid: string,
  offerId: string,
): Promise<void> {
  await ensureTables();
  await pool.query(
    `UPDATE collab_negotiations
     SET state = 'approved', offer_id = $2, updated_at = now()
     WHERE igsid = $1`,
    [igsid, offerId],
  );
}

/** Get the current collab entry state for an igsid (for the inbox UI). */
export async function getCollabEntryState(igsid: string): Promise<CollabEntry | null> {
  await ensureTables();
  const { rows } = await pool.query<CollabEntry & { updated_at: Date }>(
    `SELECT * FROM collab_negotiations WHERE igsid = $1`,
    [igsid],
  );
  return rows[0] ? rowToEntry(rows[0]) : null;
}
