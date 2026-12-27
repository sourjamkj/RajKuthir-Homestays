import { balanceOnlineLink } from "./balance-payment";
import { depositTokenFor } from "./deposit-repo";
import {
  EXTRA_PAYMENT_TEMPLATE,
  OTA_CHANNELS,
  extraPaymentButtonParam,
  extraPaymentParams,
  extraPaymentText,
} from "./extra-payment-rules";
import { pool } from "@workspace/db";
import { SITE_ORIGIN } from "./seo";
import { renderTemplatePreview } from "./whatsapp-templates";
import { logger } from "./logger";
import { getOrCreateConversation, storeOutbound } from "./wa-webhook";
import { isWithin24h } from "./wa-webhook-rules";
import { isWhatsappEnabled, sendInteractive, sendTemplate, toWhatsappNumber } from "./whatsapp-client";

export type ExtraPaymentResult =
  | { ok: true; amountPaise: number; how: "chat" | "template"; to: string; url: string }
  | { ok: false; status: number; error: string };

/**
 * The console's "Ask to pay on WhatsApp" (Sourja, 21 Dec 2026): asks the guest for exactly what the
 * booking confirmation shows as still to pay. On a channel booking that is the extras added here, such as
 * an extra guest, charged directly. Inside the 24-hour window it is a chat message with a Pay button to a
 * Razorpay link (or the stay's UPI page when online links are off); outside it, the rk_extra_payment
 * template with a Pay button to the stay's payment page. Only ever on the owner's press.
 */
export async function askToPayOnWhatsapp(bookingId: string): Promise<ExtraPaymentResult> {
  if (!isWhatsappEnabled()) return { ok: false, status: 503, error: "WhatsApp sending is off on the site." };
  const balance = await (await import("./invoices")).confirmationBalance(bookingId);
  if (!balance.ok) return balance;
  const { booking } = balance;
  const amountPaise = balance.balancePaise;
  if (amountPaise < 100) return { ok: false, status: 409, error: "Nothing is left to pay on this stay." };
  if (!booking.reference) return { ok: false, status: 409, error: "This booking has no RK reference yet." };
  const to = toWhatsappNumber(booking.guestPhone);
  if (!to) return { ok: false, status: 409, error: "This booking has no WhatsApp number. Add the guest's phone in Edit details first." };

  const deposit = await depositTokenFor(booking.id);
  const page = deposit ? `${SITE_ORIGIN}/deposit/${deposit.token}?pay=balance` : null;
  const channel = OTA_CHANNELS.includes(booking.source);
  const conversation = await getOrCreateConversation(to);

  if (isWithin24h(conversation.lastInboundAt)) {
    const online = await balanceOnlineLink(booking.id);
    const url = online.ok ? online.link.url : page;
    if (!url) return { ok: false, status: 503, error: online.ok ? "No payment page for this stay." : online.error };
    const text = extraPaymentText({ name: booking.guestName, amountPaise, reference: booking.reference, channel });
    const amount = `₹${Math.round(amountPaise / 100).toLocaleString("en-IN")}`;
    const sent = await sendInteractive({ to, message: { type: "cta_url", body: text, buttonText: `Pay ${amount}`, url } });
    if (!sent.ok) return { ok: false, status: 502, error: `WhatsApp didn't take the message: ${sent.error}` };
    await storeOutbound({ waId: sent.providerMessageId, phone: to, type: "interactive", text, payload: { source: "owner_inbox", kind: "extra_payment", bookingId: booking.id } }).catch(
      (error) => logger.warn({ err: error }, "Payment request not mirrored to the inbox"),
    );
    return { ok: true, amountPaise, how: "chat", to, url };
  }

  if (!deposit || !page) return { ok: false, status: 503, error: "No payment page for this stay, so the template can't carry a Pay button." };
  const sent = await sendTemplate({
    manual: true,
    to,
    templateName: EXTRA_PAYMENT_TEMPLATE,
    languageCode: "en",
    params: extraPaymentParams({ name: booking.guestName, amountPaise, reference: booking.reference }),
    urlButtonParam: extraPaymentButtonParam(deposit.token),
  });
  if (!sent.ok) {
    return {
      ok: false,
      status: 502,
      error: `The guest's 24-hour WhatsApp window is closed, and the ${EXTRA_PAYMENT_TEMPLATE} template didn't send (${sent.error}). It needs Meta's approval first.`,
    };
  }
  return { ok: true, amountPaise, how: "template", to, url: page };
}

export type PaymentRequestPreview =
  | { ok: true; amountPaise: number; to: string; guestName: string | null; how: "chat" | "template"; text: string }
  | { ok: false; status: number; error: string };

/**
 * What "Ask to pay on WhatsApp" would send, shown in the console before the owner presses Send
 * (Sourja, 21 Dec 2026: a clear form with a Send button, not a button pressed twice). Reads only:
 * makes no payment link and opens no chat.
 */
export async function previewPaymentRequest(bookingId: string): Promise<PaymentRequestPreview> {
  if (!isWhatsappEnabled()) return { ok: false, status: 503, error: "WhatsApp sending is off on the site." };
  const balance = await (await import("./invoices")).confirmationBalance(bookingId);
  if (!balance.ok) return balance;
  const { booking } = balance;
  const amountPaise = balance.balancePaise;
  if (amountPaise < 100) return { ok: false, status: 409, error: "Nothing is left to pay on this stay." };
  if (!booking.reference) return { ok: false, status: 409, error: "This booking has no RK reference yet." };
  const to = toWhatsappNumber(booking.guestPhone);
  if (!to) return { ok: false, status: 409, error: "This booking has no WhatsApp number. Add the guest's phone in Edit details first." };
  const { rows } = await pool
    .query<{ last_inbound_at: Date | null }>("SELECT last_inbound_at FROM wa_conversations WHERE phone = $1", [to])
    .catch(() => ({ rows: [] as Array<{ last_inbound_at: Date | null }> }));
  const how = isWithin24h(rows[0]?.last_inbound_at ?? null) ? "chat" : "template";
  const params = extraPaymentParams({ name: booking.guestName, amountPaise, reference: booking.reference });
  const text =
    how === "chat"
      ? extraPaymentText({ name: booking.guestName, amountPaise, reference: booking.reference, channel: OTA_CHANNELS.includes(booking.source) })
      : renderTemplatePreview(EXTRA_PAYMENT_TEMPLATE, params);
  return { ok: true, amountPaise, to, guestName: booking.guestName, how, text };
}
