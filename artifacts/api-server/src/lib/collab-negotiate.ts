/**
 * Autonomous collab negotiation service.
 *
 * Drives the per-conversation negotiation state machine:
 *   asking_handle → asking_insights → awaiting_owner_approval → approved
 *
 * Hermes NEVER negotiates terms with creators. It only collects:
 *   1. Instagram handle
 *   2. Insights screenshot (last 30 days)
 * Then submits a proposal via submit_collab_proposal for the owner's
 * Approve tap on Telegram. No dates, rates, discounts, or deliverables
 * are ever discussed with the creator.
 *
 * Never throws — failures fall back to handing the conversation to the owner.
 */
import { pool } from "@workspace/db";
import { logger } from "./logger";
import {
  buildProposalInput,
  collabAskHandle,
  collabAskInsights,
  collabAwaitingOwner,
  collabHandOff,
  initialCollabEntry,
  collabNegotiateStep,
  type CollabEntry,
} from "./collab-negotiation-rules";
import { proposeCollabDeal } from "./collab-service";
import { collabCeilings } from "./owner-settings-state";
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
  offer_id        uuid,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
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
    offerId: row.offer_id,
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
         offer_id = $10, updated_at = now()
     WHERE igsid = $1`,
    [
      entry.igsid, entry.channel, entry.state, entry.creatorHandle, entry.followers,
      entry.avgViews, entry.insightsSummary, entry.contentTheme, entry.mentionsStay,
      entry.offerId,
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
): Promise<{ reply: string | null; submitted: boolean }> {
  const entry = await getOrCreateCollabEntry(igsid, channel);
  if (entry.state === "awaiting_owner_approval" || entry.state === "approved" || entry.state === "handed_off") {
    return { reply: null, submitted: false };
  }

  const { next, reply, submitProposal } = collabNegotiateStep(entry, events, mediaAnalysis);

  if (submitProposal) {
    const proposalInput = buildProposalInput(next, collabCeilings());
    if (!proposalInput) {
      // Can't propose without handle + insights; hand off to owner
      await saveCollabEntry({ ...next, state: "handed_off" });
      return { reply: collabHandOff(next.creatorHandle ?? ""), submitted: false };
    }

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
