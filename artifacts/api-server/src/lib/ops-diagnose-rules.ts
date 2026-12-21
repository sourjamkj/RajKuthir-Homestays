import { sanitize } from "./ops-rules.ts";

/**
 * Agent Ryan's read-only diagnose readout (/api/ops/diagnose): why an outbox message has
 * not gone. Pure: the repo hands in one row per message with its holds already looked up.
 * Never carries the phone number, the text, the template variables or the booking.
 */
export type OutboxRow = {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  sendAfter: Date | null;
  lastAttemptAt: Date | null;
  claimedUntil: Date | null;
  paused: boolean;
  ownerEdited: boolean;
  deliveryStatus: string | null;
  error: string | null;
  hasPhone: boolean;
  bookingPaused: boolean;
  circuitOpen: boolean;
  /** Held while the owner writes to this guest himself (switch waTakeoverHold on). */
  takeoverHeld: boolean;
  /** guest_onboarding.status for the stay, or null when there is no ID check. */
  onboarding: string | null;
};

const ARRIVAL_KINDS = new Set(["checkin_reminder", "checkin_welcome", "checkin_deposit", "balance_due"]);

/** Same holds, in the same order, as claimDueMessages; the first that applies is the reason. */
export function holdReason(r: OutboxRow, now: Date, confirmationWaitsForId = true): string {
  if (r.status === "draft") return "Draft: waits for the owner (its kind is not ticked for auto-send, or approval is required).";
  if (r.status === "failed") return `Failed after ${r.attempts} attempt(s): ${r.error ? sanitize(r.error).slice(0, 240) : "no error recorded"}.`;
  if (r.status !== "pending") return `Status ${r.status}${r.deliveryStatus ? `, Meta delivery ${r.deliveryStatus}` : ""}.`;
  if (r.paused) return "Paused by the owner.";
  if (r.bookingPaused) return "The owner paused all messages for this stay.";
  if (!r.hasPhone) return "No phone number on the booking yet; it goes once one is added.";
  if (r.takeoverHeld) return "Held: the owner is writing to this guest; it goes 1 hour after the owner's last message, or at once on Send now.";
  if (r.circuitOpen) return "Held: Meta refused this template or the account recently, so its kind is on hold (outbox_circuit).";
  if (ARRIVAL_KINDS.has(r.kind) && r.onboarding !== null && r.onboarding !== "verified") return `Waits for the guests' ID check (now ${r.onboarding}).`;
  if (confirmationWaitsForId && r.kind === "booking_confirmed" && r.onboarding !== "verified") return "The confirmation PDF waits for a verified ID check.";
  if (r.sendAfter && r.sendAfter > now) return "Not due yet.";
  if (r.claimedUntil && r.claimedUntil > now) {
    return r.lastAttemptAt ? "Being sent now (Meta call in progress)." : "Claimed by the drain, not sent yet.";
  }
  const retried = r.attempts > 0 ? ` It has failed ${r.attempts} time(s) before${r.error ? `: ${sanitize(r.error).slice(0, 200)}` : ""}.` : "";
  return `Sendable and due: the drain (every 2 min) should take it. If it stays, the drain is not running, the API is in manual mode, or the deposit gate holds a check-in welcome.${retried}`;
}
