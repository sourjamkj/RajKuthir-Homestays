import { v2TemplateName } from "./templates-v2.ts";

/**
 * Owner's rule, 22 Dec 2026: "if any of the flow is triggered manually, there shouldn't be a repeat of the
 * same through the automation process". A manual send is the console, Hermes (the check-in keyword's stay
 * page) or Ryan's pay ask; each counts as the automatic message of the same kind.
 */
type Payload = { source?: string; templateName?: string; kind?: string; depositPaid?: boolean; manual?: boolean } | null;

const SAME_AS: Readonly<Record<string, readonly string[]>> = {
  checkin_reminder: ["rk_checkin_reminder_v2"],
  checkin_welcome: ["rk_stay_details_v2"],
  checkin_deposit: ["rk_deposit_due_v2"],
  verification_reminder: ["rk_id_reminder_v2", "rk_payment_received_v2"],
  checkout_today: ["rk_checkout_v2"],
  deposit_refunded: ["rk_deposit_refunded_v2"],
  balance_due: ["rk_balance_due", "rk_extra_payment"],
};

/** Hours a manual send stands in for a repeating ask; one-shot kinds look back to the booking. */
export const MANUAL_WINDOW_HOURS: Readonly<Record<string, number>> = {
  checkin_deposit: 3,
  verification_reminder: 3,
  balance_due: 3,
  review_request: 48,
};

/** True when this manual outbound message already did the job of an automatic message of `kind`. */
export function manualSendCovers(kind: string, payload: Payload): boolean {
  if (!payload || payload.source === "notifications") return false;
  if (payload.kind === "stay_page") {
    // The stay page asks for the deposit until it is paid, then is the check-in welcome.
    return kind === (payload.depositPaid ? "checkin_welcome" : "checkin_deposit");
  }
  if (payload.kind === "extra_payment") return kind === "balance_due";
  // Every template send is mirrored with its name, the automation's too, so only those marked manual count.
  const name = payload.manual && payload.templateName ? v2TemplateName(payload.templateName) : "";
  if (!name) return false;
  if (kind === "review_request") return /^rk_review_/.test(name);
  return (SAME_AS[kind] ?? []).includes(name);
}
