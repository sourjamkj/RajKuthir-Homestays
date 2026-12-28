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
 * The creator is never asked for budgets or discounts and never quoted a price: terms come only
 * from the owner, after the Approve tap. Once they have accepted, a date question is answered from
 * the calendar (open weeknights, no peak or code-held nights) and the host still confirms.
 *
 * Never throws — failures fall back to handing the conversation to the owner.
 */
import { NEGOTIATION_SQL } from "./collab-negotiate-sql";
import { createHash } from "node:crypto";
import { pool } from "@workspace/db";
import { logger } from "./logger";
import { reopenedAfterExpiry, settledByCode,
  adoptHostOffer,
  buildProposalInput,
  collabAwaitingOwner,
  collabHandOff,
  initialCollabEntry,
  collabNegotiateStep,
  alreadySent,
  asksForCall,
  collabCallAnswer,
  collabDealSummary,
  acceptanceRecorded,
  latestHostOffer,
  type CollabEntry,
} from "./collab-negotiation-rules";
import { proposeCollabDeal } from "./collab-service";
import { answerCreatorDates } from "./collab-dates";
import { codedCollabOfferForSender, recordCollabTrace } from "./collab-repo";
import { collabCeilings, hermesCollabOfferOn, hermesCollabOn } from "./owner-settings-state";
import { fetchCreatorPublicStats } from "./ig-client";
import { getPeaks } from "./rates-repo";
import { addDaysIso } from "./collab-rules";
import { sendOwnerTelegramMessage } from "./telegram-owner";
import { type IgEvent } from "./ig-rules";
import { extractCreatorHandle, type IgMediaAnalysis } from "./ig-multimodal-rules";
import { creatorAnalysis, summarizeNegotiations, type NegotiationLogRow, type NegotiationSummary } from "./collab-cmo-rules";
import { notifyOwner } from "./owner-alerts";
import { collabBookingSteps } from "./collab-booking-rules";
import { deskHandover, deskInvite, deskLink } from "./collab-handoff-rules";
import { handoffTokenFor } from "./collab-handoff";



let migrated = false;

async function ensureTables(): Promise<void> {
  if (migrated) return;
  await pool.query(NEGOTIATION_SQL);
  migrated = true;
}

/**
 * Runs the negotiation migration at boot, so the table has every column the
 * Drizzle schema names before the startup schema check and before any chat.
 * Resolves false on failure; the lazy ensureTables() before each read still covers it.
 */
export function ensureCollabNegotiationTables(): Promise<boolean> {
  return ensureTables().then(() => true, () => false);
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
type StepOutcome = { reply: string | null; submitted: boolean; handToHost: boolean; cmoNote: string | null };

export async function runCollabNegotiationStep(
  igsid: string,
  channel: "instagram" | "whatsapp",
  events: IgEvent[],
  mediaAnalysis: IgMediaAnalysis | null,
  /** The Instagram account the creator writes from ("@name"): that is their handle, so it is never asked for. */
  accountHandle: string | null = null,
): Promise<StepOutcome> {
  const latestIn = [...events].reverse().find((e) => e.direction === "in");
  const callAsk = asksForCall(latestIn?.text);
  // The step runs first, so dates, guest numbers or an acceptance sent with the call request still count.
  let out = await negotiationStep(igsid, channel, events, mediaAnalysis, accountHandle);
  if (callAsk) out = await answerCallAsk(igsid, channel, events, out, latestIn);
  else if (channel === "instagram" && out.submitted && out.reply && acceptanceRecorded(await negotiationOutcomes(igsid).catch(() => []))) {
    // Accepted just now: the creator can carry on with the booking desk on WhatsApp (the code still waits for Approve).
    const link = await deskLinkFor(igsid, true).catch(() => null);
    if (link) out = { ...out, reply: `${out.reply}\n\n${deskInvite(link)}` };
  }
  if (out.reply && alreadySent(events, out.reply)) {
    // Several messages close together, or a repeat question: the same line never goes out twice in one chat.
    await recordCollabTrace({ channel, senderRef: igsid, handle: accountHandle, event: "engine", detail: "same reply already sent in this chat, not repeated" });
    return { ...out, reply: null };
  }
  return out;
}

/**
 * A creator asking for a number or a call (owner's rule, 27 Dec: "complete the negotiations and then transfer to me").
 * Before the terms are agreed: no number, the negotiation goes on. Once the creator has accepted: the handover,
 * with the host number, and the host gets the whole deal.
 */
async function answerCallAsk(
  igsid: string,
  channel: "instagram" | "whatsapp",
  events: IgEvent[],
  out: StepOutcome,
  latestIn: IgEvent | undefined,
): Promise<StepOutcome> {
  const entry = await getCollabEntryState(igsid).catch(() => null);
  // Settled = a recorded acceptance of an offer (this turn's is logged before we get here), never just the state.
  const settled = acceptanceRecorded(await negotiationOutcomes(igsid).catch(() => []));
  if (!settled || !entry) {
    await recordCollabTrace({ channel, senderRef: igsid, handle: entry?.creatorHandle ?? null, event: "engine", detail: "asked for a call before the terms were agreed: no number, negotiation goes on" });
    return { ...out, reply: collabCallAnswer(out.reply, false, "") };
  }
  const deliverables = buildProposalInput(entry, collabCeilings())?.deliverablesNote ?? null;
  const link = channel === "instagram" ? await deskLinkFor(igsid, false).catch(() => null) : null;
  // Sourja's own number stays private: the creator moves to the booking desk, where Sourja sees their number.
  const handover = link ? deskHandover(link) : "Our host, Sourja, will take it from here and will be in touch in this chat.";
  const sent = events.filter((e) => e.direction === "in").slice(-8).map((e) => e.text || (e.mediaUrls?.length ? "[picture]" : "")).filter(Boolean);
  await notifyOwner({
    event: "guest_wants_host",
    title: `${entry.creatorHandle ?? "A creator"} accepted and wants a call`,
    body: `${collabDealSummary(entry, deliverables)}\n\nThey were given the WhatsApp booking desk link; you get their number when they write there. Their last messages:\n${sent.join("\n")}\n\nThe stay and the code still wait for your Approve.`,
    dedupeKey: `collab-call:${igsid}:${latestIn?.timestampMs ?? ""}`,
    href: channel === "instagram" ? "/admin/instagram" : "/admin/whatsapp",
  }).catch(() => undefined);
  await recordCollabTrace({ channel, senderRef: igsid, handle: entry.creatorHandle, event: "engine", detail: "accepted and asked for a call: given the WhatsApp booking desk link, owner alerted" });
  const ceilings = collabCeilings();
  const coded = await codedCollabOfferForSender(igsid).catch(() => null);
  const steps = collabBookingSteps({
    channel,
    code: coded?.couponCode ?? null,
    free: (entry.proposedKind ?? "free") === "free",
    minNights: entry.proposedNights ?? ceilings.minNights,
    maxNights: null,
    maxGuests: entry.proposedParty ?? ceilings.maxGuests,
    weekdaysOnly: ceilings.weekdaysOnly,
  });
  return { ...out, reply: collabCallAnswer(out.reply, true, handover, steps) };
}

async function negotiationStep(
  igsid: string,
  channel: "instagram" | "whatsapp",
  events: IgEvent[],
  mediaAnalysis: IgMediaAnalysis | null,
  accountHandle: string | null,
): Promise<StepOutcome> {
  const loaded = await getOrCreateCollabEntry(igsid, channel);
  const coded = await codedCollabOfferForSender(igsid).catch(() => null);
  // While their code is valid the deal is settled; once it has expired, a fresh offer is allowed.
  const settled = settledByCode(loaded, Boolean(coded)) ?? reopenedAfterExpiry(loaded, Boolean(coded));
  if (settled) {
    await saveCollabEntry(settled);
    const why = coded ? `already has code ${coded.couponCode}: no new card` : "earlier code expired: a new offer is allowed";
    await recordCollabTrace({ channel, senderRef: igsid, handle: settled.creatorHandle, event: "engine", detail: `${loaded.state} → ${settled.state} · ${why}` });
  }
  const saved = settled ?? loaded;
  const stored = channel === "instagram" && !saved.creatorHandle && accountHandle ? { ...saved, creatorHandle: accountHandle } : saved;
  const hostOffer = latestHostOffer(events);
  const guestHandle = [...events].reverse().map((e) => (e.direction === "in" ? extractCreatorHandle(e.text) : null)).find(Boolean) ?? null;
  const adopted = hostOffer ? adoptHostOffer(stored, hostOffer, mediaAnalysis?.handle ?? guestHandle, collabCeilings().maxGuests) : null;
  const entry = adopted ?? stored;
  const trace = (from: CollabEntry, to: CollabEntry, note: string | null) =>
    recordCollabTrace({
      channel,
      senderRef: igsid,
      handle: to.creatorHandle ?? from.creatorHandle ?? null,
      event: "engine",
      detail: [
        `${from.state} → ${to.state}`,
        to.creatorTier ? `tier ${to.creatorTier}` : null,
        to.state === "offered" && to.proposedNights ? `offered ${to.proposedNights} free nights` : null,
        note,
      ].filter(Boolean).join(" · "),
    });
  if (adopted) await trace(stored, adopted, "your own offer in the chat picked up");
  if (entry.state === "awaiting_owner_approval" || entry.state === "proposed" || entry.state === "approved") {
    // The creator accepted and the host hasn't confirmed yet: a date question gets the calendar, not "Sourja will reply".
    const todayIso = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const dates = await answerCreatorDates(events, entry.proposedNights ?? 2, todayIso, coded?.couponCode ?? null);
    if (dates) {
      await trace(entry, entry, dates.note);
      const who = entry.creatorHandle ?? "A creator";
      await notifyOwner({
        event: "guest_wants_host",
        title: `${who} asked about collab dates`,
        body: `They were told:\n${dates.reply}\n\n${coded ? `Nothing is booked: they book with their code ${coded.couponCode}.` : "Nothing is booked: confirm the dates and send the code."}`,
        dedupeKey: `collab-dates:${igsid}:${dates.note}`,
        href: "/admin/guests#collab-codes",
      }).catch(() => undefined);
      return { reply: dates.reply, submitted: false, handToHost: false, cmoNote: null };
    }
  }
  if (entry.state === "awaiting_owner_approval" || entry.state === "proposed" || entry.state === "approved" || entry.state === "handed_off") {
    await trace(entry, entry, "no step: already with the host");
    return { reply: null, submitted: false, handToHost: false, cmoNote: null };
  }

  const ceilings = collabCeilings();
  const offerMode = hermesCollabOn() && hermesCollabOfferOn();
  const peaks = offerMode ? await getPeaks().catch(() => []) : [];
  const todayIso = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  // Public profile check just before the opening offer; the Approve card runs its own (collab-service.ts).
  const handle = entry.creatorHandle ?? mediaAnalysis?.handle ?? null;
  const aboutToOffer = offerMode && entry.state !== "offered" && Boolean(handle);
  const lookup = aboutToOffer && handle ? await fetchCreatorPublicStats(handle) : null;
  const publicStats = lookup?.stats ?? null;

  const step = collabNegotiateStep(entry, events, mediaAnalysis, { offerMode, ceilings, peaks, todayIso, publicStats });
  const profileNote = !offerMode ? "hosting offer off" : aboutToOffer ? (publicStats ? "public profile checked" : `public profile not available: ${lookup?.reason}`) : null;
  const { next, reply, submitProposal } = step;
  const cmoNote = step.cmoNote ?? null;
  if (step.learning) await logNegotiation(igsid, step.learning).catch(() => undefined);

  if (submitProposal) {
    const proposalInput = buildProposalInput(next, ceilings);
    if (!proposalInput) {
      await saveCollabEntry({ ...next, state: "handed_off" });
      await trace(entry, { ...next, state: "handed_off" }, "proposal incomplete, handed to host");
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
      creator: { contentTheme: next.contentTheme, mentionsStay: next.mentionsStay, creator: mediaAnalysis?.creator ?? null },
    });

    if (result.submitted && result.offerId) {
      await saveCollabEntry({
        ...next,
        state: "awaiting_owner_approval",
        offerId: result.offerId,
        rationale: proposalInput.rationale,
      });
      await trace(entry, { ...next, state: "awaiting_owner_approval" }, [profileNote, "sent to your Approve card"].filter(Boolean).join(" · "));
      // In offer mode the creator already accepted, so they get the CMO's thank-you line,
      // or, when their acceptance named dates, whether those dates are open.
      const dates = await answerCreatorDates(events, next.proposedNights ?? 2, todayIso);
      const named = dates && !dates.note.includes("no dates named") ? dates : null;
      if (named) await trace(next, { ...next, state: "awaiting_owner_approval" }, named.note);
      return { reply: named?.reply ?? reply ?? collabAwaitingOwner(next.creatorHandle ?? ""), submitted: true, handToHost: false, cmoNote };
    }

    logger.info({ reason: result.internalReason ?? "unknown" }, "Collab proposal not submitted; handed to host");
    await saveCollabEntry({ ...next, state: "handed_off" });
    await trace(entry, { ...next, state: "handed_off" }, `proposal not submitted (${result.internalReason ?? "unknown"}), handed to host`);
    return { reply: collabHandOff(next.creatorHandle ?? ""), submitted: false, handToHost: true, cmoNote };
  }

  await saveCollabEntry(next);
  // The owner gets the profile analysis with every offer Hermes makes (and when a creator falls below the offer bar).
  if (step.cmoNote && next.state !== entry.state && (next.state === "offered" || next.state === "handed_off")) {
    const analysis = creatorAnalysis({
      handle: next.creatorHandle ?? "",
      followers: next.followers,
      avgViews: next.avgViews,
      contentTheme: next.contentTheme,
      mentionsStay: next.mentionsStay,
      creator: mediaAnalysis?.creator ?? null,
      publicStats,
      lookupReason: lookup?.reason,
    });
    await tellOwnerAnalysis(igsid, channel, next, analysis);
  }
  await trace(entry, next, [profileNote, step.handToHost ? "handed to host" : null].filter(Boolean).join(" · ") || null);
  return { reply, submitted: false, handToHost: Boolean(step.handToHost), cmoNote };
}

async function tellOwnerAnalysis(igsid: string, channel: "instagram" | "whatsapp", entry: CollabEntry, analysis: string): Promise<void> {
  const handle = entry.creatorHandle ?? "a creator";
  const head =
    entry.state === "offered"
      ? `Hermes offered ${handle} ${entry.proposedNights ?? "?"} complimentary weeknights on ${channel === "instagram" ? "Instagram" : "WhatsApp"}. Their answer comes to your Approve card.`
      : `${handle} is below the auto-offer bar, so Hermes passed the chat to you.`;
  const text = `${head}\n\n${analysis}`;
  const tg = await sendOwnerTelegramMessage(text).catch(() => ({ ok: false as const }));
  if (!tg.ok) {
    await notifyOwner({ event: "guest_wants_host", title: `Collab analysis: ${handle}`, body: text, dedupeKey: `collab-analysis:${igsid}:${entry.state}`, href: "/admin/book-pay" }).catch(() => undefined);
  }
  await recordCollabTrace({ channel, senderRef: igsid, handle: entry.creatorHandle, event: "analysis", detail: `${tg.ok ? "sent on Telegram" : "Telegram failed, console alert sent"}\n${analysis}` });
}

/** The booking desk link for this chat's deal, with the creator's handle typed in. */
async function deskLinkFor(igsid: string, fresh: boolean): Promise<string> {
  const entry = await getCollabEntryState(igsid).catch(() => null);
  return deskLink(await handoffTokenFor(igsid, fresh), entry?.creatorHandle ?? null);
}

/** The outcomes logged for this chat (accepted, countered, ...). */
async function negotiationOutcomes(igsid: string): Promise<string[]> {
  await ensureTables();
  const { rows } = await pool.query<{ outcome: string }>(`SELECT outcome FROM collab_negotiation_log WHERE igsid_hash = $1`, [igsidHash(igsid)]);
  return rows.map((r) => r.outcome);
}

const igsidHash = (igsid: string) => createHash("sha256").update(igsid).digest("hex").slice(0, 16);

/** One outcome row for learning. No message text and no raw sender id. */
async function logNegotiation(igsid: string, row: NegotiationLogRow): Promise<void> {
  await ensureTables();
  await pool.query(
    `INSERT INTO collab_negotiation_log (igsid_hash, tier, event, outcome, offered_nights, rounds) VALUES ($1, $2, $3, $4, $5, $6)`,
    [igsidHash(igsid), row.tier, row.event, row.outcome, row.offeredNights, row.rounds],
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
