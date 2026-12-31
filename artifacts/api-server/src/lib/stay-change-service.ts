import { bookings, db } from "@workspace/db";
import { eq } from "drizzle-orm";

import { confirmExtension, quoteExtension } from "./booking-extension-repo";
import { fileStayChangePayment } from "./guest-payments-repo";
import { todayInIndia } from "./guest-lookup";
import { logger } from "./logger";
import { stayText } from "./owner-alert-rules";
import { notifyOwner } from "./owner-alerts";
import { payLinkProblem, checkoutPrefill, payLinkRequest } from "./pay-link-command-rules";
import { cancelRazorpayPaymentLink, createRazorpayPaymentLink, createRazorpayRefund, getRazorpayPayment, getRazorpayPaymentLink, getRazorpayPaymentRefunds, razorpayConfig, RazorpayError } from "./razorpay";
import { claimStayChange, createOrReuseStayChange, getStayChange, openStayChanges, type StayChangeRow } from "./stay-change-repo";
import {
  changeSummary,
  guestAppliedText,
  guestLinkText,
  HEATER_PAISE_PER_DAY,
  onlyAddsGuests,
  ownerCardText,
  paidInFull,
  STAY_CHANGE_LINK_MINUTES,
  stayChangeExpired,
  stayChangeRefundPaise,
  type StayChangeView,
} from "./stay-change-rules";
import { sendOwnerTelegramMessage } from "./telegram-owner";
import { isWithin24h } from "./wa-webhook-rules";
import { getOrCreateConversation, storeOutbound } from "./wa-webhook";
import { isWhatsappEnabled, sendInteractive, sendText } from "./whatsapp-client";

/**
 * Guest stay changes through Hermes (see stay-change-rules.ts): request -> the
 * owner's Telegram Approve/Reject -> a payment link to the guest -> the change
 * applied once paid (checked by the Book & Pay cron). Off unless
 * HERMES_STAY_CHANGES=on. Added nights, pets and heaters wait for the owner's
 * Approve; adding guests alone gets its payment link at once (owner, 27 Dec
 * 2026). The booking changes only after payment, under the booking lock.
 */
export const stayChangesOn = (): boolean => process.env["HERMES_STAY_CHANGES"]?.trim() === "on";

const digits10 = (phone: string | null | undefined) => (phone ?? "").replace(/\D/g, "").slice(-10);

type Booking = typeof bookings.$inferSelect;

function viewOf(booking: Booking, row: Pick<StayChangeRow, "oldCheckIn" | "oldCheckOut" | "newCheckIn" | "newCheckOut" | "newGuests" | "newPets" | "quotedPaise" | "quote">, old?: { guests: number | null; pets: number | null }): StayChangeView {
  const q = row.quote as Record<string, number>;
  return {
    guestName: booking.guestName,
    reference: booking.reference ?? "",
    source: booking.source,
    old: { checkIn: row.oldCheckIn, checkOut: row.oldCheckOut, guests: old?.guests ?? (q["oldGuests"] ?? booking.guests), pets: old?.pets ?? (q["oldPets"] ?? booking.pets) },
    next: { checkIn: row.newCheckIn, checkOut: row.newCheckOut, guests: row.newGuests, pets: row.newPets },
    quotedPaise: row.quotedPaise,
    parts: {
      addedNights: q["addedNights"] ?? 0,
      roomPaise: q["roomPaise"] ?? 0,
      addedGuests: q["addedGuests"] ?? 0,
      extraGuestNightPaise: q["extraGuestNightPaise"] ?? 0,
      extraGuestPaise: q["extraGuestPaise"] ?? 0,
      petPaise: q["petPaise"] ?? 0,
      heaterDays: q["heaterDays"] ?? 0,
      heaterPaise: q["heaterPaise"] ?? 0,
    },
  };
}

/** The guest's one confirmed stay that has not ended, found by their WhatsApp number (and the reference, when they have two). */
async function guestStay(phone: string, reference: string | undefined, today: string): Promise<Booking | { error: string }> {
  const rows = (await db.select().from(bookings).where(eq(bookings.status, "confirmed"))).filter(
    (b) => b.checkOut >= today && digits10(b.guestPhone) === digits10(phone) && digits10(phone).length === 10,
  );
  const ref = reference?.trim().toUpperCase();
  const matched = ref ? rows.filter((b) => b.reference?.toUpperCase() === ref || b.externalRef?.toUpperCase() === ref) : rows;
  if (matched.length === 1) return matched[0]!;
  if (matched.length === 0) return { error: "No current or upcoming booking is linked to this WhatsApp number. Hand off to the host." };
  return { error: "This number has more than one upcoming stay. Ask the guest which booking (the RK reference) and call again with it." };
}

/** Sends the guest a message inside the 24-hour window, with a Pay button when there is a link. */
async function messageGuest(phone: string, text: string, link?: { url: string; label: string }): Promise<{ ok: boolean; error?: string }> {
  if (!isWhatsappEnabled()) return { ok: false, error: "WhatsApp sending is off" };
  const conversation = await getOrCreateConversation(phone);
  if (!isWithin24h(conversation.lastInboundAt)) return { ok: false, error: "the guest's 24-hour WhatsApp window is closed" };
  const sent = link
    ? await sendInteractive({ to: phone, message: { type: "cta_url", body: text, buttonText: link.label, url: link.url } })
    : await sendText({ to: phone, text });
  if (!sent.ok) return { ok: false, error: sent.error };
  await storeOutbound({ waId: sent.providerMessageId, phone, type: link ? "interactive" : "text", text, payload: { source: "stay_change" } }).catch(() => undefined);
  return { ok: true };
}

type StayChangeAnswer = { ok: true; text: string; quotedPaise: number; duplicate: boolean; paymentLinkSent?: boolean; applied?: boolean } | { ok: false; text: string };

/** Makes the change's payment link and marks the request link_sent; nothing is sent here. */
async function makeLink(row: StayChangeRow, booking: Booking): Promise<{ ok: true; url: string } | { ok: false; status: number; text: string }> {
  const config = razorpayConfig();
  const problem = payLinkProblem({ status: booking.status, checkOut: booking.checkOut, reference: booking.reference }, todayInIndia());
  if (!config || process.env["RYAN_PAYLINKS"]?.trim() !== "on" || problem) {
    return { ok: false, status: 409, text: `Can't make the payment link (${problem ?? "payment links are off"}). The request stays open; use Change in the console instead.` };
  }
  let link;
  try {
    link = await createRazorpayPaymentLink(
      config,
      payLinkRequest({ reference: booking.reference ?? "", amountPaise: row.quotedPaise, note: "Change to your stay", now: new Date(), customer: checkoutPrefill(booking.guestName, booking.guestPhone), minutes: STAY_CHANGE_LINK_MINUTES, tag: `SC-${row.id}` }),
    );
  } catch (error) {
    const message = error instanceof RazorpayError ? error.message : "Razorpay did not answer";
    return { ok: false, status: 502, text: `Razorpay refused the link (${message}). The request stays open; tap Approve again later or use the console.` };
  }
  if (!(await claimStayChange(row.id, "pending", "link_sent", { linkId: link.id, linkUrl: link.short_url }))) {
    // Someone else got there first: this second link must not be payable.
    await cancelRazorpayPaymentLink(config, link.id).catch(() => undefined);
    return { ok: false, status: 200, text: `Already handled: ${booking.reference}.` };
  }
  return { ok: true, url: link.short_url };
}

/**
 * A guest who changes the number again gets one payable link, not two: an
 * unpaid link for another number of guests is closed first. Null when clear.
 */
async function closeOtherLinks(booking: Booking, next: { guests: number }): Promise<string | null> {
  const config = razorpayConfig();
  if (!config) return null;
  const busy = "The guest's last payment for a change to this stay is still being processed. Tell them it is, and to message again in ten minutes if they want to add more.";
  const others = (await openStayChanges()).filter((r) => r.bookingId === booking.id && r.status === "link_sent" && r.linkId);
  for (const row of others) {
    const link = await getRazorpayPaymentLink(config, row.linkId!).catch(() => null);
    if (!link || link.status === "paid" || link.status === "partially_paid") return busy;
    if (link.status === "created") {
      const alone = onlyAddsGuests(viewOf(booking, row));
      if (alone && row.newGuests === next.guests) continue;
      if (!alone) return "A payment link for another change to this stay is open. Ask the guest to pay that one first; then call again for the extra guests.";
      // Refused when the guest paid it this very moment: that change is about to be applied.
      if (!(await cancelRazorpayPaymentLink(config, row.linkId!).then(() => true, () => false))) return busy;
    }
    await claimStayChange(row.id, "link_sent", "expired");
  }
  return null;
}

/** A creator's free-code stay: more guests cost nothing, so the stay changes now and the owner is told. */
async function addFreeGuests(stay: Booking, next: { checkIn: string; checkOut: string; guests: number; pets: number }): Promise<StayChangeAnswer> {
  const result = await confirmExtension({ bookingId: stay.id, expected: { checkIn: stay.checkIn, checkOut: stay.checkOut }, next, amountPaise: 0, what: "free code, asked through Hermes" });
  if ("error" in result) return { ok: false, text: `${result.error} Hand off to the host.` };
  await notifyOwner({
    event: "booking_hold",
    title: `More guests on a free-code stay: ${stay.guestName ?? "A guest"}`,
    body: `${stayText(stay.checkIn, stay.checkOut)} · ${stay.guests ?? 1} → ${next.guests} guests · ${stay.reference}. Nothing to pay for the extra guests.`,
    href: "/admin/guests",
    dedupeKey: `free-guests:${stay.id}:${stay.guests}:${next.guests}`,
  });
  return { ok: true, quotedPaise: 0, duplicate: false, applied: true, text: `Done: the stay is now for ${next.guests} guests and the extra guests are free. Tell the guest so, and that everyone new adds an ID with the same upload link. The ₹2,500 refundable deposit stays the same.` };
}

/** Hermes's tool: prices the change; guests alone get their link at once, anything else goes to the owner as an Approve/Reject card. */
export async function requestStayChange(input: {
  phone: string;
  reference?: string;
  checkIn?: string;
  checkOut?: string;
  guests?: number;
  pets?: number;
  /** Days of room heater the guest agreed to pay for (₹400 a day). */
  heaterDays?: number;
  /** Instagram replies can't carry a payment link, so the Pay button goes to the guest's WhatsApp. */
  channel?: "whatsapp" | "instagram";
}): Promise<StayChangeAnswer> {
  if (!stayChangesOn()) return { ok: false, text: "Stay changes through you are switched off. Hand off to the host." };
  const today = todayInIndia();
  const stay = await guestStay(input.phone, input.reference, today);
  if ("error" in stay) return { ok: false, text: stay.error };
  if (!stay.reference) return { ok: false, text: "This booking has no RK reference yet. Hand off to the host." };
  // Anything the guest didn't mention stays as booked.
  const next = {
    checkIn: input.checkIn ?? stay.checkIn,
    checkOut: input.checkOut ?? stay.checkOut,
    guests: input.guests ?? stay.guests ?? 1,
    pets: input.pets ?? stay.pets ?? 0,
  };
  const heaterDays = input.heaterDays ?? 0;
  const heaterPaise = heaterDays * HEATER_PAISE_PER_DAY;
  const sameStay = next.checkIn === stay.checkIn && next.checkOut === stay.checkOut && next.guests === (stay.guests ?? 1) && next.pets === (stay.pets ?? 0);
  // A heater on its own is an extra charge on the stay as booked (the console's "extra charge" path).
  const quoted = sameStay && heaterPaise > 0 ? null : await quoteExtension(stay.id, next);
  if (quoted && "error" in quoted) return { ok: false, text: `${quoted.error} Tell the guest kindly; offer other dates only from quote_stay.` };
  if (quoted && !quoted.quote.ok) return { ok: false, text: "This change has no price to charge. Hand off to the host." };
  const totalPaise = (quoted?.quote.ok ? quoted.quote.totalPaise : 0) + heaterPaise;
  if (quoted?.quote.ok && quoted.quote.addedGuests > 0 && totalPaise === 0) return addFreeGuests(stay, next);
  if (totalPaise < 100) return { ok: false, text: "This change has no price to charge. Hand off to the host." };
  const quote = { ...(quoted?.quote ?? {}), oldGuests: stay.guests, oldPets: stay.pets, heaterDays, heaterPaise, totalPaise };
  const guestsAlone = onlyAddsGuests({ old: stay, next, parts: { heaterDays } });
  if (guestsAlone) {
    const wait = await closeOtherLinks(stay, next);
    if (wait) return { ok: false, text: wait };
  }
  const { row, created } = await createOrReuseStayChange({
    bookingId: stay.id,
    phone: input.phone,
    oldCheckIn: stay.checkIn,
    oldCheckOut: stay.checkOut,
    newCheckIn: next.checkIn,
    newCheckOut: next.checkOut,
    newGuests: next.guests,
    newPets: next.pets,
    quotedPaise: totalPaise,
    quote,
  });
  const rupees = `₹${Math.round(row.quotedPaise / 100).toLocaleString("en-IN")}`;
  if (guestsAlone) {
    const view = viewOf(stay, row);
    const once = `The stay changes to ${row.newGuests} guests by itself once it is paid, and each new guest adds an ID with the same upload link. No approval is needed; don't hand this off.`;
    const share = (url: string) => input.channel === "instagram"
      ? `Tell the guest the price, ${rupees} for ${changeSummary(view)}, and that the payment link is waiting on WhatsApp: ask them to message +91 84201 13934 there from the number on their booking. ${once}`
      : `Give the guest the price, ${rupees} for ${changeSummary(view)}, and this payment link, valid ${STAY_CHANGE_LINK_MINUTES} minutes: ${url} ${once}`;
    if (row.status === "link_sent" && row.linkUrl) return { ok: true, quotedPaise: row.quotedPaise, duplicate: true, paymentLinkSent: true, text: share(row.linkUrl) };
    const link = await makeLink(row, stay);
    if (link.ok) {
      logger.info({ bookingId: stay.id, changeId: row.id, quotedPaise: row.quotedPaise, guests: row.newGuests }, "Extra guests priced and payment link made without approval");
      const sent = await messageGuest(row.phone, guestLinkText(view), { url: link.url, label: `Pay ${rupees}` });
      return {
        ok: true,
        quotedPaise: row.quotedPaise,
        duplicate: false,
        paymentLinkSent: true,
        text: sent.ok ? `The guest just got the price (${rupees} for ${changeSummary(view)}) with a Pay button, valid ${STAY_CHANGE_LINK_MINUTES} minutes. Say in one line that the button is ${input.channel === "instagram" ? "in their WhatsApp chat with us" : "just above"}. ${once}` : share(link.url),
      };
    }
    logger.warn({ changeId: row.id, reason: link.text }, "Extra guests: no payment link, so the owner gets the card");
  }
  if (created) {
    const card = ownerCardText(viewOf(stay, row));
    const tg = await sendOwnerTelegramMessage(card, [[["Approve & send link", `sc:a:${row.id}`], ["Reject", `sc:r:${row.id}`]]]).catch(() => ({ ok: false as const }));
    if (!tg.ok) {
      await notifyOwner({ event: "guest_wants_host", title: `Stay change: ${stay.reference}`, body: `${card}\nTelegram did not take the card; use Change in the console.`, dedupeKey: `stay-change:${row.id}`, href: "/admin/guests" }).catch(() => undefined);
    }
    logger.info({ bookingId: stay.id, changeId: row.id, quotedPaise: row.quotedPaise }, "Stay change requested through Hermes");
  }
  return {
    ok: true,
    quotedPaise: row.quotedPaise,
    duplicate: !created,
    text: `${created ? "Sent" : "Already sent"} to the host for approval. Tell the guest: the change costs ${rupees}; our host will confirm it shortly, then a payment link comes here on WhatsApp, and the booking is updated once it is paid. Never say it is approved or confirmed.`,
  };
}

/** The owner's Telegram tap (sc:a / sc:r via Agent Ryan). */
export async function reviewStayChange(id: string, action: "approve" | "reject"): Promise<{ status: number; text: string }> {
  const row = await getStayChange(id);
  if (!row) return { status: 404, text: "That change request no longer exists." };
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, row.bookingId)).limit(1);
  if (!booking) return { status: 404, text: "That booking no longer exists." };
  const view = viewOf(booking, row);
  if (row.status !== "pending") return { status: 200, text: `Already handled: ${view.reference} change is ${row.status.replace("_", " ")}.` };
  if (stayChangeExpired(row, new Date())) {
    await claimStayChange(id, "pending", "expired");
    return { status: 200, text: `This request from ${view.reference} expired before it was decided. Nothing was sent to the guest.` };
  }
  if (action === "reject") {
    await claimStayChange(id, "pending", "rejected");
    return { status: 200, text: `Rejected the change for ${view.reference}. Nothing was sent to the guest; reply in the WhatsApp inbox if you want to tell them.` };
  }

  // The nights may have gone since the guest asked: re-check before asking anyone to pay.
  const recheck = await quoteExtension(
    row.bookingId,
    { checkIn: row.newCheckIn, checkOut: row.newCheckOut, guests: row.newGuests, pets: row.newPets },
    { chargeOnly: view.parts.heaterPaise > 0 },
  );
  if ("error" in recheck) {
    await claimStayChange(id, "pending", "failed", { error: recheck.error });
    return { status: 200, text: `Can't approve ${view.reference}: ${recheck.error} Nothing was sent to the guest.` };
  }
  const link = await makeLink(row, booking);
  if (!link.ok) return { status: link.status, text: link.text };
  const amount = `₹${Math.round(row.quotedPaise / 100).toLocaleString("en-IN")}`;
  const sent = await messageGuest(row.phone, guestLinkText(view), { url: link.url, label: `Pay ${amount}` });
  return {
    status: 200,
    text: sent.ok
      ? `Approved ${view.reference}: ${amount} payment link sent to the guest on WhatsApp, valid ${STAY_CHANGE_LINK_MINUTES} minutes, with any added nights held until then. The stay changes once it is paid; you'll hear here.`
      : `Approved ${view.reference}, but the WhatsApp message didn't go (${sent.error}). Forward this link yourself within ${STAY_CHANGE_LINK_MINUTES} minutes: ${link.url}`,
  };
}

/** Book & Pay cron: applies paid changes and drops old ones. Never throws. */
export async function reconcileStayChanges(now = new Date()): Promise<void> {
  if (!stayChangesOn()) return;
  const config = razorpayConfig();
  let rows: StayChangeRow[];
  try {
    rows = await openStayChanges();
  } catch (error) {
    logger.error({ err: error }, "Could not read stay changes");
    return;
  }
  for (const row of rows) {
    try {
      if (row.status === "link_sent" && row.linkId && config) {
        const link = await getRazorpayPaymentLink(config, row.linkId);
        if (paidInFull(link, row.quotedPaise)) {
          await applyPaidChange(row, link.payments?.find((p) => p.status === "captured") ?? null, now);
          continue;
        }
      }
      if (stayChangeExpired(row, now)) await claimStayChange(row.id, row.status, "expired");
    } catch (error) {
      logger.warn({ err: error instanceof Error ? error.message : "unknown", changeId: row.id }, "Stay change check failed for one request");
    }
  }
}

async function applyPaidChange(row: StayChangeRow, payment: { payment_id: string; amount: number } | null, now: Date): Promise<void> {
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, row.bookingId)).limit(1);
  if (!booking) return;
  const view = viewOf(booking, row);
  const result = await confirmExtension({
    bookingId: row.bookingId,
    expected: { checkIn: row.oldCheckIn, checkOut: row.oldCheckOut },
    next: { checkIn: row.newCheckIn, checkOut: row.newCheckOut, guests: row.newGuests, pets: row.newPets },
    amountPaise: row.quotedPaise,
    what: view.parts.heaterDays > 0 ? `asked on WhatsApp, paid by link (incl. room heater ${view.parts.heaterDays} day${view.parts.heaterDays === 1 ? "" : "s"})` : "asked on WhatsApp, paid by link",
    now,
  });
  if ("error" in result) {
    if (await claimStayChange(row.id, "link_sent", "failed", { paymentId: payment?.payment_id, error: result.error })) {
      const amount = `₹${Math.round(row.quotedPaise / 100).toLocaleString("en-IN")}`;
      await sendOwnerTelegramMessage(
        payment
          ? `${view.reference} paid ${amount} for a change that can no longer be made: ${result.error} Tap Refund to send that payment back, or arrange it with the guest. Nothing was sent to the guest.`
          : `${view.reference} paid ${amount} for a change that can no longer be made: ${result.error} Refund it in Razorpay or arrange it with the guest. Nothing was sent to the guest.`,
        payment ? [[[`Refund ${amount}`, `sc:f:${row.id}`]]] : undefined,
      ).catch(() => undefined);
    }
    return;
  }
  if (!(await claimStayChange(row.id, "link_sent", "applied", { paymentId: payment?.payment_id }))) return;
  if (payment) {
    await fileStayChangePayment(row.bookingId, {
      paymentId: payment.payment_id,
      amountPaise: payment.amount,
      phone: digits10(row.phone) || null,
      paidOn: todayInIndia(now),
      note: `${view.reference}: change to the stay (SC-${row.id})`,
    }).catch((error) => logger.error({ err: error, changeId: row.id }, "Stay change applied but its payment was not filed"));
  }
  const sent = await messageGuest(row.phone, guestAppliedText(view));
  await sendOwnerTelegramMessage(
    `${view.reference} paid ₹${Math.round(row.quotedPaise / 100).toLocaleString("en-IN")} and the stay is changed: ${changeSummary(view)}. The confirmation now shows it.${sent.ok ? " The guest was told on WhatsApp." : ` The guest wasn't told (${sent.error}).`}`,
  ).catch(() => undefined);
  logger.info({ changeId: row.id, bookingId: row.bookingId }, "Paid stay change applied");
}

/**
 * The owner's confirmed Refund tap (sc:g) on a paid change that could not be
 * made. Refunds that one Razorpay payment, once: the row moves failed ->
 * refunding before any money moves, so a double tap refunds nothing more.
 */
export async function refundStayChange(id: string): Promise<{ status: number; text: string }> {
  const row = await getStayChange(id);
  if (!row) return { status: 404, text: "That change request no longer exists." };
  if (row.status === "refunded" || row.status === "refunding") return { status: 200, text: "Already refunded (or being refunded). Nothing more was sent back." };
  if (row.status !== "failed" || !row.paymentId) return { status: 200, text: "There is no paid change to refund here. Nothing was refunded." };
  const config = razorpayConfig();
  if (!config) return { status: 409, text: "Razorpay isn't set up on the site, so nothing was refunded. Refund it in the Razorpay dashboard." };
  if (!(await claimStayChange(id, "failed", "refunding"))) return { status: 200, text: "Already handled. Nothing more was refunded." };
  const back = (text: string) => claimStayChange(id, "refunding", "failed").then(() => ({ status: 200, text }));
  try {
    const existing = (await getRazorpayPaymentRefunds(config, row.paymentId)).filter((r) => r.status !== "failed");
    if (existing.length) {
      await claimStayChange(id, "refunding", "refunded");
      return { status: 200, text: "Razorpay already shows a refund on that payment, so nothing more was sent back." };
    }
    const payment = await getRazorpayPayment(config, row.paymentId);
    const due = stayChangeRefundPaise(payment, row.quotedPaise);
    if (!due.ok) return await back(`Not refunded: ${due.error}. Check it in the Razorpay dashboard.`);
    const refund = await createRazorpayRefund(config, row.paymentId, { amountPaise: due.amountPaise, receipt: `SC-${row.id}`, note: "Stay change that could not be made" });
    await claimStayChange(id, "refunding", "refunded");
    return {
      status: 200,
      text: `Refund of ₹${Math.round(due.amountPaise / 100).toLocaleString("en-IN")} started on Razorpay (${refund.status}). It goes back to the account the guest paid from, usually in 5 to 7 working days. Nothing was sent to the guest; tell them in the WhatsApp inbox if you want.`,
    };
  } catch (error) {
    const message = error instanceof RazorpayError ? error.message : "Razorpay did not answer";
    logger.warn({ err: message, changeId: id }, "Stay change refund failed");
    return await back(`Razorpay refused the refund (${message}). Nothing was refunded; the Refund button still works, or use the Razorpay dashboard.`);
  }
}
