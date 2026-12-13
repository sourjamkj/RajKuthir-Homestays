/**
 * Autonomous collab negotiation service.
 *
 * Drives the per-conversation negotiation state machine:
 *   asking_handle   → ask for Instagram handle
 *   asking_insights → ask for Insights screenshot
 *   awaiting_owner_approval → handle + Insights went to the owner's Approve card
 *   approved        → owner approved, offer sent
 *   handed_off      → handed to owner manually
 *
 * The creator is never asked for dates, budgets or discounts and never quoted a price:
 * terms come only from the owner, after the Approve tap.
 *
 * Never throws — failures fall back to handing the conversation to the owner.
 */
import { createHash } from "node:crypto";
import { pool } from "@workspace/db";
import { logger } from "./logger";
import {
  buildProposalInput,
  collabAwaitingOwner,
  collabHandOff,
  initialCollabEntry,
  collabNegotiateStep,
  type CollabEntry,
} from "./collab-negotiation-rules";
import { proposeCollabDeal } from "./collab-service";
import { collabCeilings, hermesCollabOfferOn, hermesCollabOn } from "./owner-settings-state";
import { fetchCreatorPublicStats } from "./ig-client";
import { getPeaks } from "./rates-repo";
import { addDaysIso } from "./collab-rules";
import { sendOwnerTelegramMessage } from "./telegram-owner";
import { type IgEvent } from "./ig-rules";
import { type IgMediaAnalysis } from "./ig-multimodal-rules";
import { summarizeNegotiations, type NegotiationLogRow, type NegotiationSummary } from "./collab-cmo-rules";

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
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS rationale text;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS creator_tier text;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS negotiation_rounds integer NOT NULL DEFAULT 0;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS cash_asks integer NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS collab_negotiation_log (
  id             serial PRIMARY KEY,
  igsid_hash     text NOT NULL,
  tier           text,
  event          text NOT NULL,
  outcome        text NOT NULL,
  offered_nights integer,
  rounds         integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS collab_negotiation_log_created_idx ON collab_negotiation_log (created_at DESC);
-- collab-repo.ts creates this table first with a narrower shape, so the CREATE above can be a no-op in production.
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS proposed_check_in text;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS proposed_check_out text;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS proposed_nights integer;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS proposed_party integer;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS min_nights integer;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS max_nights integer;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS max_guests integer;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS allow_pets boolean;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS stay_from text;
ALTER TABLE collab_negotiations ADD COLUMN IF NOT EXISTS stay_to text;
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
    creatorTier: row.creator_tier ?? null,
    negotiationRounds: row.negotiation_rounds ?? 0,
    cashAsks: row.cash_asks ?? 0,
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
         offer_id = $16, rationale = $17, creator_tier = $18,
         negotiation_rounds = $19, cash_asks = $20, updated_at = now()
     WHERE igsid = $1`,
    [
      entry.igsid, entry.channel, entry.state, entry.creatorHandle, entry.followers,
      entry.avgViews, entry.insightsSummary, entry.contentTheme, entry.mentionsStay,
      entry.proposedCheckIn, entry.proposedCheckOut, entry.proposedNights,
      entry.proposedParty, entry.proposedKind, entry.proposedValue, entry.offerId,
      entry.rationale, entry.creatorTier ?? null, entry.negotiationRounds ?? 0, entry.cashAsks ?? 0,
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
  _quoteResult?: unknown,
): Promise<{ reply: string | null; submitted: boolean; handToHost: boolean; cmoNote: string | null }> {
  const entry = await getOrCreateCollabEntry(igsid, channel);
  if (entry.state === "awaiting_owner_approval" || entry.state === "proposed" || entry.state === "approved" || entry.state === "handed_off") {
    return { reply: null, submitted: false, handToHost: false, cmoNote: null };
  }

  const ceilings = collabCeilings();
  const offerMode = hermesCollabOn() && hermesCollabOfferOn();
  const peaks = offerMode ? await getPeaks().catch(() => []) : [];
  const todayIso = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  // Public profile check, once, just before the opening offer (best effort; null when Meta refuses).
  const handle = entry.creatorHandle ?? mediaAnalysis?.handle ?? null;
  const aboutToOffer = offerMode && entry.state !== "offered" && Boolean(handle);
  const publicStats = aboutToOffer && handle ? await fetchCreatorPublicStats(handle).catch(() => null) : null;

  const step = collabNegotiateStep(entry, events, mediaAnalysis, { offerMode, ceilings, peaks, todayIso, publicStats });
  const { next, reply, submitProposal } = step;
  const cmoNote = step.cmoNote ?? null;
  if (step.learning) await logNegotiation(igsid, step.learning).catch(() => undefined);

  if (submitProposal) {
    const proposalInput = buildProposalInput(next, ceilings);
    if (!proposalInput) {
      await saveCollabEntry({ ...next, state: "handed_off" });
      return { reply: collabHandOff(next.creatorHandle ?? ""), submitted: false, handToHost: true, cmoNote };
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
        rationale: proposalInput.rationale,
      });
      // In offer mode the creator already accepted, so they get the CMO's thank-you line.
      return { reply: reply ?? collabAwaitingOwner(next.creatorHandle ?? ""), submitted: true, handToHost: false, cmoNote };
    }

    logger.info({ reason: result.internalReason ?? "unknown" }, "Collab proposal not submitted; handed to host");
    await saveCollabEntry({ ...next, state: "handed_off" });
    return { reply: collabHandOff(next.creatorHandle ?? ""), submitted: false, handToHost: true, cmoNote };
  }

  await saveCollabEntry(next);
  return { reply, submitted: false, handToHost: Boolean(step.handToHost), cmoNote };
}

/** One outcome row for learning. No message text and no raw sender id. */
async function logNegotiation(igsid: string, row: NegotiationLogRow): Promise<void> {
  await ensureTables();
  await pool.query(
    `INSERT INTO collab_negotiation_log (igsid_hash, tier, event, outcome, offered_nights, rounds) VALUES ($1, $2, $3, $4, $5, $6)`,
    [createHash("sha256").update(igsid).digest("hex").slice(0, 16), row.tier, row.event, row.outcome, row.offeredNights, row.rounds],
  );
}

/** What the negotiations taught us over the last `days`: counts and proposed style changes. */
export async function negotiationLearning(days = 90): Promise<NegotiationSummary & { days: number }> {
  await ensureTables();
  const { rows } = await pool.query<{ tier: string | null; event: string; outcome: string; offered_nights: number | null; rounds: number }>(
    `SELECT tier, event, outcome, offered_nights, rounds FROM collab_negotiation_log
      WHERE created_at > now() - make_interval(days => $1::int) ORDER BY created_at`,
    [days],
  );
  const summary = summarizeNegotiations(
    rows.map((r) => ({
      tier: r.tier as NegotiationLogRow["tier"],
      event: r.event as NegotiationLogRow["event"],
      outcome: r.outcome as NegotiationLogRow["outcome"],
      offeredNights: r.offered_nights,
      rounds: r.rounds,
    })),
  );
  return { ...summary, days };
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
