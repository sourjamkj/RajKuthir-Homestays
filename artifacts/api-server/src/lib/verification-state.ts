/**
 * When can a stay's IDs be treated as checked?
 *
 * The `guest_onboarding` row says "verified" when the guest filed their own
 * documents and the owner accepted them. An admin upload is itself the owner's
 * acceptance, so the documents carry the same meaning even when the row was
 * never touched (an OTA stay that has no onboarding row at all, or one still
 * saying `pending`). Reading readiness only from the row made the console say
 * "Guest ID verification is not complete yet" for a stay whose every ID the
 * owner had just uploaded and marked verified.
 *
 * The rule is deliberately narrow:
 *
 * - nothing filed → not ready (there is nothing to send);
 * - anything rejected → not ready (the owner still has to look at it);
 * - every live document verified → ready.
 *
 * Nothing here can waive a payment or a deposit: it only answers a question
 * about documents that already exist.
 */

export type DocumentStatus = "pending" | "submitted" | "verified" | "rejected" | string;

/** Are the documents themselves fully verified? */
export function documentsSayVerified(documents: ReadonlyArray<{ status: DocumentStatus }>): boolean {
  if (!documents.length) return false;
  if (documents.some((document) => document.status === "rejected")) return false;
  return documents.every((document) => document.status === "verified");
}

/**
 * Whether every guest the booking lists has a verified ID (West Bengal homestay rules: every guest is checked).
 * Unknown when the booking has no guest count, or none of its files says which guest it belongs to
 * (files from before guest slots existed): then the files alone decide, as before.
 */
export function idsCoverParty(coverage: { verifiedGuests: number; slotted: boolean; partySize: number | null }): boolean {
  if (!coverage.partySize || coverage.partySize < 1 || !coverage.slotted) return true;
  return coverage.verifiedGuests >= coverage.partySize;
}

/**
 * The status the console should show.
 *
 * A row that already says `verified` is left alone. A row that says anything
 * else is upgraded only when the documents prove it — never downgraded, so a
 * deliberate block stays visible.
 */
export function effectiveOnboardingStatus<T extends string>(
  rowStatus: T | null | undefined,
  documents: ReadonlyArray<{ status: DocumentStatus }>,
  /** False when a guest the booking lists has no verified ID yet (idsCoverParty): never verified then. */
  covered = true,
): T | "verified" | "pending" | null {
  if (!covered) return rowStatus === "verified" ? "pending" : (rowStatus ?? null);
  if (rowStatus === "verified") return "verified";
  if (documentsSayVerified(documents)) return "verified";
  return rowStatus ?? null;
}
