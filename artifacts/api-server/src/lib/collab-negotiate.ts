/**
 * Autonomous collab negotiation service.
 *
 * Drives the per-conversation negotiation state machine:
 *   asking_handle → asking_insights → negotiating → proposed → approved
 *
 * Hermes uses guest tools (quote_stay, start_ig_stay_booking) to negotiate
 * dates and rates within the owner's collabCeilings, then calls
 * submit_collab_proposal to create a pending offer. The owner taps Approve
 * on Telegram to finalize. No terms are shared with the creator until
 * Approve is tapped.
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
  initialNegotiation,
  negotiateStep,
  type NegotiationEntry,
} from "./collab-negotiation-rules";
import { proposeCollabDeal } from "./collab-service";
import { collabCeilings, hermesCollabOn } from "./owner-settings-state";
import { getPeaks } from "./rates-repo";
import { addDaysIso } from "./collab-rules";
import type { CollabProposalInput } from "./collab-rules";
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

let migrated = false;

async function ensureTables(): Promise<void> {
  if (migrated) return;
  await pool.query(NEGOTIATION_SQL);
  migrated = true;
}

function rowToEntry(row: any): NegotiationEntry {
  return {
    igsid: row.igsid,
    channel: row.channel as "instagram" | "whatsapp",
    state: row.state as NegotiationEntry["state"],
    creatorHandle: row.creator_handle,
    followers: row.followers,
    avgViews: row.avg_views,
    insightsSummary: row.insights_summary,
    contentTheme: row.content_theme,
    mentionsStay: row.mentions_stay,
    proposedKind: row.proposed_kind,
    proposedValue: row.proposed_value,
    minNights: row.min_nights,
    maxNights: row.max_nights,
    maxGuests: row.max_guests,
    allowPets: row.allow_pets,
    stayFrom: row.stay_from,
    stayTo: row.stay_to,
    deliverablesNote: row.deliverables_note,
    rationale: row.rationale,
    offerId: row.offer_id,
    updatedAt: row.updated_at?.toISOString() ?? new Date().toISOString(),
  };
}

function entryToRow(entry: NegotiationEntry): any {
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
    proposed_kind: entry.proposedKind,
    proposed_value: entry.proposedValue,
    min_nights: entry.minNights,
    max_nights: entry.maxNights,
    max_guests: entry.maxGuests,
    allow_pets: entry.allowPets,
    stay_from: entry.stayFrom,
    stay_to: entry.stayTo,
    deliverables_note: entry.deliverablesNote,
    rationale: entry.rationale,
    offer_id: entry.offerId,
    updated_at: new Date(),
  };
}

export async function getOrCreateNegotiation(
  igsid: string,
  channel: "instagram" | "whatsapp",
): Promise<NegotiationEntry> {
  await ensureTables();
  const { rows } = await pool.query<NegotiationEntry & { updated_at: Date }>(
    `SELECT * FROM collab_negotiations WHERE igsid = $1`,
    [igsid],
  );
  if (rows[0]) return rowToEntry(rows[0]);

  const entry = initialNegotiation(igsid, channel);
  await pool.query(
    `INSERT INTO collab_negotiations (igsid, channel, state, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (igsid) DO NOTHING`,
    [entry.igsid, entry.channel, entry.state],
  );
  return entry;
}

export async function saveNegotiation(entry: NegotiationEntry): Promise<void> {
  await ensureTables();
  await pool.query(
    `UPDATE collab_negotiations
     SET channel = $2, state = $3, creator_handle = $4, followers = $5, avg_views = $6,
         insights_summary = $7, content_theme = $8, mentions_stay = $9,
         proposed_kind = $10, proposed_value = $11, min_nights = $12,
         max_nights = $13, max_guests = $14, allow_pets = $15,
         stay_from = $16, stay_to = $17, deliverables_note = $18,
         rationale = $19, offer_id = $20, updated_at = now()
     WHERE igsid = $1`,
    [
      entry.igsid, entry.channel, entry.state, entry.creatorHandle, entry.followers,
      entry.avgViews, entry.insightsSummary, entry.contentTheme, entry.mentionsStay,
      entry.proposedKind, entry.proposedValue, entry.minNights, entry.maxNights,
      entry.maxGuests, entry.allowPets, entry.stayFrom, entry.stayTo,
      entry.deliverablesNote, entry.rationale, entry.offerId,
    ],
  );
}

/**
 * Run one negotiation step for a conversation.
 * Returns the reply text to send (or null if nothing to send) and whether
 * a proposal was submitted (owner approval needed).
 */
export async function runNegotiationStep(
  igsid: string,
  channel: "instagram" | "whatsapp",
  events: IgEvent[],
  mediaAnalysis: IgMediaAnalysis | null,
): Promise<{ reply: string | null; submitted: boolean }> {
  if (!hermesCollabOn()) {
    return { reply: null, submitted: false };
  }

  const entry = await getOrCreateNegotiation(igsid, channel);
  if (entry.state === "proposed" || entry.state === "approved" || entry.state === "handed_off") {
    return { reply: null, submitted: false };
  }

  const { next, reply, submitProposal } = negotiateStep(entry, events, mediaAnalysis);

  if (submitProposal) {
    const proposalInput = buildProposalInput(next, collabCeilings());
    if (!proposalInput) {
      // Can't propose without handle + insights; hand off to owner
      await saveNegotiation({ ...next, state: "handed_off" });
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
      await saveNegotiation({
        ...next,
        state: "proposed",
        offerId: result.offerId,
        rationale: proposalInput.rationale,
      });
      return { reply: collabAwaitingOwner(next.creatorHandle ?? ""), submitted: true };
    }

    // Proposal failed validation; hand off to owner
    await saveNegotiation({ ...next, state: "handed_off" });
    return { reply: collabHandOff(next.creatorHandle ?? ""), submitted: false };
  }

  await saveNegotiation(next);
  return { reply, submitted: false };
}

/** Mark a negotiation as approved (owner tapped Approve on Telegram). */
export async function markNegotiationApproved(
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

/** Get the current negotiation state for an igsid (for the inbox UI). */
export async function getNegotiationState(igsid: string): Promise<NegotiationEntry | null> {
  await ensureTables();
  const { rows } = await pool.query<NegotiationEntry & { updated_at: Date }>(
    `SELECT * FROM collab_negotiations WHERE igsid = $1`,
    [igsid],
  );
  return rows[0] ? rowToEntry(rows[0]) : null;
}
