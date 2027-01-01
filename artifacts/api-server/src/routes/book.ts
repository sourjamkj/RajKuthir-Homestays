import { Router, type IRouter, type Request } from "express";
import QRCode from "qrcode";

import { requireAdmin } from "../lib/admin-auth";
import { logger } from "../lib/logger";
import { normaliseMobile } from "../lib/phone";
import { createLimiter } from "../lib/rate-limit";
import { quoteForEnquiry, nightsOf, type QuoteResult } from "../lib/enquiry-quote";
import { getRatePlan, minimumStay, rateForNight, stayNightPrices, type RatePlan } from "../lib/rates-repo";
import { isWeekendNight, peakFor } from "../lib/pricing";
import { applyOffer, offerPercent, type OfferStep } from "../lib/agent-offer-rules";
import { upiDetails } from "../lib/whatsapp-templates";
import { getEnquiry, setEnquiryStatus } from "../lib/enquiries-repo";
import { MAX_HEADS_INPUT, SECURITY_DEPOSIT_PAISE } from "../lib/party";
import { breakdownLines } from "../lib/enquiry-followup";
import { looksLikeOfferToken, maskPhone, offerProblem } from "../lib/enquiry-offer-rules";
import { enquiryIdForOffer } from "../lib/enquiry-offers";
import { termsOf } from "../lib/enquiry-terms";
import { loadPricer } from "../lib/enquiry-view";
import { SITE_ORIGIN } from "../lib/seo";
import {
  checkScreenshot,
  clashesWith,
  guestDocument,
  guestStatusText,
  holdBlocks,
  looksLikePayToken,
  nextFreeWindows,
  normaliseUtr,
  secondsLeft,
  settingsProblem,
  upiIntentUrl,
  type BookPaySettings,
} from "../lib/book-pay-rules";
import { startHold, type StartInput } from "../lib/book-pay-start";
import { acceptedQuoteMatches } from "../lib/guest-booking-rules";
import {
  findById,
  findByEnquiryId,
  cancelByGuest,
  findByToken,
  getBookPaySettings,
  getScreenshot,
  isNotMigrated,
  listForAdmin,
  logPaymentEvent,
  markExpiryNotified,
  applyCouponToHold,
  undoCouponOnHold,
  offerStartStore,
  pgStartStore,
  readTakenRanges,
  saveBookPaySettings,
  setDecision,
  submitUtr,
} from "../lib/book-pay-repo";
import { bookingSummaryMessages, confirmedMessage, expiredMessage, ownerUtrAlert } from "../lib/book-pay-messages";
import { ownerEmail, sendEmail } from "../lib/book-pay-notify";
import { confirmPaymentRequest, waLink } from "../lib/book-pay-confirm";
import { quoteWithCoupon } from "../lib/coupon-checkout";
import { createCoupon, ensureCouponTables, redemptionFor, setCouponActive, setCouponPosts } from "../lib/coupons-repo";
import { windowPeakProblem } from "../lib/coupon-rules";
import { postsList, postsNote } from "../lib/collab-stay-rules";
import { db } from "@workspace/db";
import { buildBookingSummary, buildConfirmation, sendConfirmation } from "../lib/invoices";
import { CashfreeError, cashfreeConfig } from "../lib/cashfree-client";
import { checkoutMethod, looksLikeOrderId, orderIdFromWebhook, verifyWebhook } from "../lib/cashfree-rules";
import { findOrder, gatewayInfoFor } from "../lib/cashfree-repo";
import { RazorpayError, razorpayConfig } from "../lib/razorpay";
import { razorpaySignatureValid } from "../lib/razorpay-rules";
import { cancellationRefund } from "../lib/cancellation-rules";
import { cardFeeFor, onlinePaymentMode, refundOnline, settleOrder, startCheckout } from "../lib/cashfree-service";
import { onlineRecentlyFailed, showManualUpi } from "../lib/owner-settings-rules";
import { manualUpiEnabled } from "../lib/owner-settings-state";
import { notifyOwner } from "../lib/owner-alerts";
import { freeStayAlert, holdAlert, partyText, utrAlert } from "../lib/owner-alert-rules";

/**
 * Self-serve Book & Pay by UPI, on top of the existing enquiry pipeline:
 *
 *   /book/quote  price + availability          (public, rate-limited)
 *   /book/start  enquiry + quote + hold         (public, rate-limited)
 *   /book/pay    the guest's payment page data  (bearer token)
 *   /book/pay/utr  "I have paid", with UTR      (bearer token)
 *   /admin/book-pay…  verify, confirm, reject   (owner only)
 *
 * Every amount is recomputed here from dates and party size. No price the
 * browser sends is ever read.
 */

const router: IRouter = Router();

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HOUR = 60 * 60 * 1000;

// Generous: the home-page form re-prices as the guest changes dates.
const quoteLimiter = createLimiter(120, HOUR);
const startLimiter = createLimiter(20, HOUR);
const payLimiter = createLimiter(60, HOUR);
const utrLimiter = createLimiter(10, HOUR);
const cancelLimiter = createLimiter(10, HOUR);
const couponLimiter = createLimiter(20, HOUR);

function ipOf(req: Request): string {
  return req.ip ?? "unknown";
}

function text(value: unknown, max: number): string | null {
  const raw = String(value ?? "").trim();
  return raw ? raw.slice(0, max) : null;
}

function whole(value: unknown, min: number, max: number): number | null {
  if (value === null || value === undefined || value === "") return min === 0 ? 0 : null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

/** Today's date in India — what "the past" means for a check-in. */
function todayInIndia(now = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

function notReady(res: import("express").Response) {
  res.status(503).json({
    error: "Online booking is not switched on yet. Please send an enquiry or WhatsApp us instead.",
  });
}

type Party = { checkIn: string; checkOut: string; adults: number; children: number; pets: number };

/** Dates and party from a request body, or the reason they are unusable. */
export function readParty(body: unknown): { ok: true; party: Party } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const checkIn = text(b.checkIn, 10);
  const checkOut = text(b.checkOut, 10);
  if (!checkIn || !checkOut || !ISO_DATE.test(checkIn) || !ISO_DATE.test(checkOut)) {
    return { ok: false, error: "Choose a check-in and check-out date." };
  }
  if (checkOut <= checkIn) return { ok: false, error: "Check-out must be after check-in." };
  if (checkIn < todayInIndia()) return { ok: false, error: "Check-in cannot be in the past." };
  if (nightsOf(checkIn, checkOut).length > 30) {
    return { ok: false, error: "For stays longer than 30 nights, please send an enquiry." };
  }

  const adults = whole(b.adults, 1, MAX_HEADS_INPUT);
  const children = whole(b.children, 0, MAX_HEADS_INPUT);
  const pets = whole(b.pets, 0, 4);
  if (adults === null || children === null || pets === null || adults + children > MAX_HEADS_INPUT) {
    return { ok: false, error: "Check the number of guests and pets." };
  }

  return { ok: true, party: { checkIn, checkOut, adults, children, pets } };
}

function priceParty(plan: RatePlan, party: Party, settings: BookPaySettings): QuoteResult {
  return quoteForEnquiry(
    party,
    (isoDate, guests) => rateForNight(plan, isoDate, guests),
    {
      nightPrices: (nights, guests) => stayNightPrices(plan, nights, guests),
      minimumStay: (nights) => minimumStay(plan, nights),
      advancePercent: settings.advancePercent,
      now: new Date(),
    },
  );
}

/** The WhatsApp agent's offer on a priced stay (step 0 = list price). Peak stays never get one. */
function agentOffer(plan: RatePlan, quote: Extract<QuoteResult, { ok: true }>, settings: BookPaySettings, step: OfferStep) {
  const nightly = quote.nightly;
  if (!nightly) {
    // No per-night prices to discount: list price.
    const { roomPaise, totalPaise, advancePaise, balancePaise } = quote;
    return { percent: 0, roomPaise, totalPaise, advancePaise, balancePaise, savedPaise: 0 };
  }
  const peak = quote.peak !== null || nightly.some((n) => peakFor(plan.peaks, n.date) !== null);
  return applyOffer({ ...quote, nightly }, offerPercent(step, settings.agentOfferMaxPercent ?? 0), plan.ladder.floorPaise, peak);
}

/** Each night as the guest should see it: date, price, weekend, peak. */
function perNight(plan: RatePlan, party: Party, quote: QuoteResult) {
  if (!quote.ok) return [];
  const nights = nightsOf(party.checkIn, party.checkOut);
  const prices = stayNightPrices(plan, nights, quote.breakdown.ratedGuests);
  const surcharge = quote.extraGuestPaise / Math.max(quote.nights, 1);
  return nights.map((date, index) => ({
    date,
    paise: (prices[index] ?? 0) + surcharge,
    weekend: isWeekendNight(date),
    peak: peakFor(plan.peaks, date)?.label ?? null,
  }));
}

/* -------------------------------- public ------------------------------- */

/**
 * The public price check: availability, the full price and the next free
 * windows, with no guest data. Shared by /book/quote and the WhatsApp agent's
 * guest connector (mcp-guest.ts).
 */
export async function priceCheck(party: Party, step: OfferStep = 0) {
  const [plan, settings, taken] = await Promise.all([
    getRatePlan(),
    getBookPaySettings(),
    readTakenRanges(),
  ]);
  const quote = priceParty(plan, party, settings);
  const stay = { startDate: party.checkIn, endDate: party.checkOut };
  const today = todayInIndia();

  if (!quote.ok) {
    // Usually a peak minimum stay. Say so, and offer stays that meet it.
    const min = minimumStay(plan, nightsOf(party.checkIn, party.checkOut));
    return {
      available: false,
      reason: quote.reason,
      nextFree: nextFreeWindows(stay, taken, { today, minNights: min?.minNights }),
    };
  }

  const clash = clashesWith(stay, taken);
  if (clash) {
    return {
      available: false,
      reason: "Some of those nights are already taken.",
      nextFree: nextFreeWindows(stay, taken, { today }),
    };
  }

  return {
    available: true,
    checkIn: quote.checkIn,
    checkOut: quote.checkOut,
    nights: quote.nights,
    guests: quote.guests,
    perNight: perNight(plan, party, quote),
    roomPaise: quote.roomPaise,
    extraGuestPaise: quote.extraGuestPaise,
    petPaise: quote.petPaise,
    totalPaise: quote.totalPaise,
    advancePaise: quote.advancePaise,
    balancePaise: quote.balancePaise,
    advancePercent: quote.advancePercent,
    peak: quote.peak,
    holdMinutes: settings.holdMinutes,
    onlineBooking: upiDetails() !== null || onlinePaymentMode() !== null,
    // The WhatsApp agent's offer: what the guest pays at this step. canOffer: a higher step would cost less.
    agentOffer: (() => {
      const at = agentOffer(plan, quote, settings, step);
      const top = agentOffer(plan, quote, settings, 2);
      return { step, ...at, canOffer: top.savedPaise > at.savedPaise };
    })(),
  };
}

/**
 * A code a guest typed on WhatsApp, against the stay at list price (Hermes's offer never
 * stacks with a code). Only codes the owner ticked "Also usable on WhatsApp" pass.
 */
export async function hermesCouponQuote(party: Party, raw: unknown, now = new Date()) {
  const [plan, settings] = await Promise.all([getRatePlan(), getBookPaySettings()]);
  const listed = priceParty(plan, party, settings);
  if (!listed.ok) return { ok: false as const, error: listed.reason };
  return quoteWithCoupon({ raw, quote: listed, peaks: plan.peaks, today: todayInIndia(now), channel: "hermes" });
}

/**
 * Start the same Book & Pay hold for the WhatsApp guest agent. Money, nights
 * and availability are recalculated by this server; a changed quote is never
 * silently charged. Verified online payment uses the existing auto-confirm
 * webhook; UPI QR/UTR remains pending until owner verification.
 */
export async function startGuestBookingHold(input: {
  name: string;
  phone: string;
  email?: string | null;
  requests?: string | null;
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  pets: number;
  acceptedQuote: {
    checkIn: string;
    checkOut: string;
    adults: number;
    children: number;
    pets: number;
    totalPaise: number;
    advancePaise: number;
    /** The agent's offer step the guest accepted (0 = list price). */
    offerStep?: OfferStep;
    /** A guest's code the quote was priced with (WhatsApp only; never with an offer step). */
    coupon?: string;
  };
  channel?: "whatsapp" | "instagram";
}): Promise<
  | {
      ok: true;
      payUrl: string;
      reference: string;
      enquiryId: string;
      holdExpiresAt: string;
      totalPaise: number;
      advancePaise: number;
      resumed: boolean;
      onlinePayment: boolean;
      upiAvailable: boolean;
    }
  | { ok: false; reason: "invalid" | "not_ready" | "rate_limited" | "quote_changed" | "unavailable" | "failed"; message: string; quote?: unknown; nextFree?: unknown }
> {
  const name = input.name.trim().slice(0, 120);
  const phone = normaliseMobile(input.phone);
  const email = input.email?.trim() || null;
  const requests = input.requests?.trim().slice(0, 1000) || null;
  if (name.length < 2 || !phone || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    return { ok: false, reason: "invalid", message: "Please check the guest's name, Indian mobile number and email address." };
  }
  if (!upiDetails() && !onlinePaymentMode()) {
    return { ok: false, reason: "not_ready", message: "Online booking payments are not enabled right now. Please hand this enquiry to the host." };
  }
  const channelKey = input.channel === "instagram" ? "ig-agent" : "wa-agent";
  const channelLabel = input.channel === "instagram" ? "Instagram" : "WhatsApp";
  if (startLimiter(`${channelKey}:${phone}`)) {
    return { ok: false, reason: "rate_limited", message: "Too many booking attempts for this phone number. Please contact the host." };
  }

  const read = readParty(input);
  if (!read.ok) return { ok: false, reason: "invalid", message: read.error };

  try {
    const [plan, settings] = await Promise.all([getRatePlan(), getBookPaySettings()]);
    const listed = priceParty(plan, read.party, settings);
    if (!listed.ok) return { ok: false, reason: "unavailable", message: listed.reason };
    // The accepted offer is re-priced here from the step alone; the agent never supplies the discount.
    const step = input.acceptedQuote.offerStep ?? 0;
    const offered = agentOffer(plan, listed, settings, step);
    let quote = { ...listed, roomPaise: offered.roomPaise, totalPaise: offered.totalPaise, advancePaise: offered.advancePaise, balancePaise: offered.balancePaise };
    // A guest's code: priced again here from the code alone, like the offer step.
    let use: { id: string; listTotalPaise: number } | undefined;
    let codeNote: string | null = null;
    if (input.acceptedQuote.coupon) {
      if (input.channel === "instagram") return { ok: false, reason: "invalid", message: "Codes can be used on WhatsApp or our website, not on Instagram." };
      if (step) return { ok: false, reason: "invalid", message: "A code can't be combined with the direct-booking offer. Quote the code price or the offer, not both." };
      const coded = await quoteWithCoupon({ raw: input.acceptedQuote.coupon, quote: listed, peaks: plan.peaks, today: todayInIndia(), channel: "hermes" });
      if (!coded.ok) return { ok: false, reason: "invalid", message: coded.error };
      quote = coded.quote;
      use = coded.use;
      codeNote = `${channelLabel} code ${coded.coupon.code} (${coded.coupon.label})`;
    }
    const currentAcceptedShape = {
      checkIn: read.party.checkIn,
      checkOut: read.party.checkOut,
      adults: read.party.adults,
      children: read.party.children,
      pets: read.party.pets,
      totalPaise: quote.totalPaise,
      advancePaise: quote.advancePaise,
    };
    if (!acceptedQuoteMatches(input.acceptedQuote, currentAcceptedShape)) {
      return {
        ok: false,
        reason: "quote_changed",
        message: "The price or advance changed since the guest accepted the quote. Show the updated quote and ask for acceptance again.",
        quote: {
          checkIn: read.party.checkIn,
          checkOut: read.party.checkOut,
          adults: read.party.adults,
          children: read.party.children,
          pets: read.party.pets,
          totalPaise: quote.totalPaise,
          advancePaise: quote.advancePaise,
          balancePaise: quote.balancePaise,
          nights: quote.nights,
          peak: quote.peak,
        },
      };
    }

    const now = new Date();
    const result = await startHold(
      pgStartStore,
      {
        ...read.party,
        name,
        phone,
        email,
        // The owner sees the agent's offer on the enquiry.
        requests: [
          requests,
          offered.percent > 0 && !use ? `${channelLabel} offer: ${offered.percent}% off (₹${offered.savedPaise / 100} saved)` : null,
          codeNote,
        ].filter(Boolean).join(" · ") || null,
      },
      quote,
      settings,
      now,
      todayInIndia(now),
      use,
    );
    if (!result.ok) {
      return {
        ok: false,
        reason: result.status === 409 ? "unavailable" : "failed",
        message: result.error,
        ...(result.status === 409 ? { nextFree: result.nextFree } : {}),
      };
    }

    logger.info(
      { paymentRequestId: result.paymentRequestId, enquiryId: result.enquiryId },
      result.resumed ? `${channelLabel} agent resumed a Book & Pay hold` : `${channelLabel} agent started a Book & Pay hold`,
    );
    if (!result.resumed) void sendSummaryEmails(result.paymentRequestId);

    return {
      ok: true,
      payUrl: `${SITE_ORIGIN}/pay#${result.token}`,
      reference: result.reference,
      enquiryId: result.enquiryId,
      holdExpiresAt: result.holdExpiresAt.toISOString(),
      totalPaise: result.totalPaise,
      advancePaise: result.advancePaise,
      resumed: result.resumed ?? false,
      onlinePayment: onlinePaymentMode() !== null,
      upiAvailable: upiDetails() !== null,
    };
  } catch (error) {
    if (isNotMigrated(error)) {
      return { ok: false, reason: "not_ready", message: "Online booking is not ready yet. Please hand this enquiry to the host." };
    }
    logger.error({ err: error }, "WhatsApp agent Book & Pay start failed");
    return { ok: false, reason: "failed", message: "Could not hold those dates just now. Please ask the guest to try again or speak to the host." };
  }
}


router.post("/book/quote", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (quoteLimiter(ipOf(req))) {
    res.status(429).json({ error: "Too many price checks from this connection. Please try again in an hour." });
    return;
  }

  const read = readParty(req.body);
  if (!read.ok) {
    res.status(400).json({ error: read.error });
    return;
  }
  const { party } = read;

  try {
    // The WhatsApp agent's offer is not for the public site.
    const { agentOffer: _offer, ...quote } = (await priceCheck(party)) as Awaited<ReturnType<typeof priceCheck>> & { agentOffer?: unknown };
    if (!req.body?.coupon || !quote.available) {
      res.json(quote);
      return;
    }
    // A code: the same stay priced again on the server with the code applied. A refused code leaves the list price.
    const [plan, settings] = await Promise.all([getRatePlan(), getBookPaySettings()]);
    const listed = priceParty(plan, party, settings);
    const coupon = listed.ok ? await quoteWithCoupon({ raw: req.body.coupon, quote: listed, peaks: plan.peaks, today: todayInIndia(), channel: "web" }) : null;
    if (!coupon?.ok) {
      res.json({ ...quote, couponError: coupon ? coupon.error : "That code can't be applied to this stay." });
      return;
    }
    const { totalPaise, advancePaise, balancePaise } = coupon.quote;
    res.json({ ...quote, totalPaise, advancePaise, balancePaise, coupon: { label: coupon.coupon.label, discountPaise: coupon.discountPaise } });
  } catch (error) {
    logger.error({ err: error }, "Book & Pay quote failed");
    res.status(500).json({ error: "Could not price those dates just now. Please try again." });
  }
});

router.post("/book/start", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (startLimiter(ipOf(req))) {
    res.status(429).json({ error: "Too many booking attempts from this connection. Please try again in an hour." });
    return;
  }
  if (!upiDetails() && !onlinePaymentMode()) {
    notReady(res);
    return;
  }

  const read = readParty(req.body);
  if (!read.ok) {
    res.status(400).json({ error: read.error });
    return;
  }

  if (req.body?.depositAck !== true) {
    res.status(400).json({ error: "Please confirm the ₹2,500 refundable security deposit to continue." });
    return;
  }

  const name = text(req.body?.name, 120);
  const rawPhone = text(req.body?.phone, 40);
  const phone = rawPhone ? normaliseMobile(rawPhone) : null;
  const email = text(req.body?.email, 200);

  if (!name || name.length < 2) {
    res.status(400).json({ error: "Please enter your name." });
    return;
  }
  if (!phone) {
    res.status(400).json({ error: "Please enter a 10-digit Indian mobile number." });
    return;
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: "That email address does not look right." });
    return;
  }

  const input: StartInput = {
    ...read.party,
    name,
    phone,
    email,
    requests: text(req.body?.requests, 1000),
  };

  try {
    const [plan, settings] = await Promise.all([getRatePlan(), getBookPaySettings()]);
    const now = new Date();
    let quote = priceParty(plan, read.party, settings);
    let use: { id: string; listTotalPaise: number } | undefined;
    let codeLabel = "";
    if (req.body?.coupon && quote.ok) {
      const coupon = await quoteWithCoupon({ raw: req.body.coupon, quote, peaks: plan.peaks, today: todayInIndia(now), channel: "web" });
      if (!coupon.ok) {
        res.status(422).json({ error: coupon.error });
        return;
      }
      quote = coupon.quote;
      use = coupon.use;
      codeLabel = coupon.coupon.label;
      input.requests = [input.requests, `Collaborator code ${coupon.coupon.code} (${coupon.coupon.label})`].filter(Boolean).join(" · ");
    }
    const result = await startHold(pgStartStore, input, quote, settings, now, todayInIndia(now), use);

    if (!result.ok) {
      res.status(result.status).json(
        result.status === 409 ? { error: result.error, nextFree: result.nextFree } : { error: result.error },
      );
      return;
    }

    logger.info(
      { paymentRequestId: result.paymentRequestId, enquiryId: result.enquiryId },
      result.resumed ? "Book & Pay hold resumed by the same guest" : "Book & Pay hold started",
    );

    // A free stay has nothing to pay: it becomes a normal confirmed booking now, with the same
    // confirmation, ID request and deposit messages as any guest.
    if (use && result.totalPaise === 0) {
      const found = await findById(result.paymentRequestId);
      const done = found ? await confirmPaymentRequest(found, { eventDetail: "complimentary stay (collaborator code)" }).catch(() => null) : null;
      if (!done?.ok) {
        // Leave no ₹0 hold behind: it would otherwise reach online checkout or an "advance never arrived" message.
        await cancelByGuest(result.paymentRequestId, result.enquiryId).catch(() => undefined);
        res.status(done ? done.status : 500).json({ error: done && "error" in done.body ? String(done.body.error) : "Could not confirm the stay just now. Please try again." });
        return;
      }
      void alertFreeStay(result.paymentRequestId, codeLabel);
      res.status(201).json({ payUrl: `/pay#${result.token}`, token: result.token, reference: result.reference, confirmed: true });
      return;
    }

    // The booking summary PDF (payment pending, QR for the advance) to the
    // guest's email, and a heads-up to the owner. In the background: neither
    // can delay or fail the guest's booking.
    if (!result.resumed) void sendSummaryEmails(result.paymentRequestId);

    // The token travels in the URL FRAGMENT, as /pre-arrival's does: a
    // fragment never reaches a server log or a Referer header.
    res.status(201).json({
      payUrl: `/pay#${result.token}`,
      token: result.token,
      reference: result.reference,
      holdExpiresAt: result.holdExpiresAt.toISOString(),
      resumed: result.resumed ?? false,
    });
  } catch (error) {
    if (isNotMigrated(error)) {
      notReady(res);
      return;
    }
    logger.error({ err: error }, "Book & Pay start failed");
    res.status(500).json({ error: "Could not hold those dates just now. Please try again." });
  }
});

/**
 * The ready-to-pay link from an enquiry reply (/offer#token): the guest's
 * dates, party and price (the owner's agreed price when set) already filled
 * in. Both calls take the token in the body, never the URL, so it stays out
 * of logs. Prices are recomputed here every time.
 */
type OfferContext =
  | { ok: false; status: number; error: string }
  | {
      ok: true;
      enquiry: NonNullable<Awaited<ReturnType<typeof getEnquiry>>>;
      quote: Awaited<ReturnType<Awaited<ReturnType<typeof loadPricer>>>>;
      ownLiveHold: boolean;
    };

async function offerContext(token: unknown, now: Date): Promise<OfferContext> {
  if (!looksLikeOfferToken(token)) return { ok: false, status: 404, error: "This link is not complete. Please open it again from our WhatsApp message." };
  const id = await enquiryIdForOffer(token);
  const enquiry = id ? await getEnquiry(id) : null;
  if (!enquiry) return { ok: false, status: 404, error: "This offer is no longer available. Message us on WhatsApp and we will send a fresh one." };
  const problem = offerProblem(enquiry, todayInIndia(now));
  if (problem) return { ok: false, status: 410, error: problem };
  const quote = (await loadPricer())(enquiry, await termsOf(enquiry.id));
  if (!quote.ok) return { ok: false, status: 422, error: "We need to check the price for these dates. Message us on WhatsApp and we will confirm it." };
  const own = await findByEnquiryId(enquiry.id);
  const ownLiveHold = !!own && (own.status === "awaiting_payment" || own.status === "submitted") && own.holdExpiresAt > now;
  if (own?.status === "confirmed") return { ok: false, status: 410, error: "This stay is already booked. See you soon!" };
  return { ok: true, enquiry, quote, ownLiveHold };
}

router.post("/book/offer", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (quoteLimiter(ipOf(req))) {
    res.status(429).json({ error: "Too many requests from this connection. Please try again in a few minutes." });
    return;
  }
  try {
    const now = new Date();
    const ctx = await offerContext(req.body?.token, now);
    if (!ctx.ok) {
      res.status(ctx.status).json({ error: ctx.error });
      return;
    }
    const { enquiry, quote } = ctx;
    if (!quote.ok) return;
    const stay = { startDate: quote.checkIn, endDate: quote.checkOut };
    const taken = ctx.ownLiveHold ? [] : await readTakenRanges(now);
    const free = !clashesWith(stay, taken);
    const pets = enquiry.pets ?? 0;
    const breakdown = quote.agreed
      ? breakdownLines(quote.priceNote).map((line) => line.replace(/^•\s*/, ""))
      : [
          `${quote.nights} night${quote.nights === 1 ? "" : "s"} for ${quote.guests} guest${quote.guests === 1 ? "" : "s"}: ₹${Math.round((quote.roomPaise + quote.extraGuestPaise) / 100).toLocaleString("en-IN")}`,
          ...(pets > 0 ? [`${pets} pet${pets === 1 ? "" : "s"}: ₹${Math.round(quote.petPaise / 100).toLocaleString("en-IN")}`] : []),
        ];
    res.json({
      name: enquiry.name,
      phoneMasked: maskPhone(enquiry.phone),
      email: enquiry.email,
      requests: enquiry.requests,
      checkIn: quote.checkIn,
      checkOut: quote.checkOut,
      nights: quote.nights,
      adults: enquiry.adults ?? 0,
      children: enquiry.children ?? 0,
      pets,
      guests: quote.guests,
      totalPaise: quote.totalPaise,
      advancePaise: quote.advancePaise,
      balancePaise: quote.balancePaise,
      peak: quote.peak,
      breakdown,
      available: free,
      nextFree: free ? [] : nextFreeWindows(stay, taken, { today: todayInIndia(now) }),
      ready: !!(upiDetails() || onlinePaymentMode()),
      securityDepositPaise: SECURITY_DEPOSIT_PAISE,
    });
  } catch (error) {
    logger.error({ err: error }, "Offer lookup failed");
    res.status(500).json({ error: "Could not open this offer just now. Please try again." });
  }
});

router.post("/book/offer/start", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (startLimiter(ipOf(req))) {
    res.status(429).json({ error: "Too many booking attempts from this connection. Please try again in an hour." });
    return;
  }
  if (!upiDetails() && !onlinePaymentMode()) {
    notReady(res);
    return;
  }
  try {
    const now = new Date();
    const ctx = await offerContext(req.body?.token, now);
    if (!ctx.ok) {
      res.status(ctx.status).json({ error: ctx.error });
      return;
    }
    const { enquiry, quote } = ctx;
    if (!quote.ok) return;

    const name = text(req.body?.name, 120) ?? enquiry.name;
    const email = text(req.body?.email, 200);
    if (name.length < 2) {
      res.status(400).json({ error: "Please enter your name." });
      return;
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: "That email address does not look right." });
      return;
    }
    const phone = normaliseMobile(enquiry.phone);
    if (!phone) {
      res.status(422).json({ error: "We could not read the phone number on this offer. Message us on WhatsApp and we will fix it." });
      return;
    }

    // Dates, party and price come from the enquiry, never from the browser.
    const input: StartInput = {
      name,
      phone,
      email: email ?? enquiry.email,
      requests: text(req.body?.requests, 1000) ?? enquiry.requests,
      checkIn: quote.checkIn,
      checkOut: quote.checkOut,
      adults: enquiry.adults ?? 0,
      children: enquiry.children ?? 0,
      pets: enquiry.pets ?? 0,
    };

    const settings = await getBookPaySettings();
    const result = await startHold(offerStartStore(enquiry.id), input, quote, settings, now, todayInIndia(now));
    if (!result.ok) {
      res.status(result.status).json(result.status === 409 ? { error: result.error, nextFree: result.nextFree } : { error: result.error });
      return;
    }

    logger.info(
      { paymentRequestId: result.paymentRequestId, enquiryId: result.enquiryId },
      result.resumed ? "Offer hold resumed" : "Hold started from the offer link",
    );
    if (!result.resumed) void sendSummaryEmails(result.paymentRequestId);

    res.status(201).json({
      payUrl: `/pay#${result.token}`,
      reference: result.reference,
      holdExpiresAt: result.holdExpiresAt.toISOString(),
      resumed: result.resumed ?? false,
    });
  } catch (error) {
    if (isNotMigrated(error)) {
      notReady(res);
      return;
    }
    logger.error({ err: error }, "Offer start failed");
    res.status(500).json({ error: "Could not hold those dates just now. Please try again." });
  }
});

/** Summary PDF to the guest (if they gave an email) and a new-booking note to the owner. Never throws. */
/** The owner's alert for a stay a free code confirmed (Sourja, 27 Dec 2026: "I should be getting notified about the booking and the number of guests"). Never throws. */
export type CollabBooking = {
  name: string;
  phone: string;
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  pets: number;
  /** Agreed posts, one per line; none means the standard list. */
  posts?: string;
  cafeDinner: boolean;
};

/**
 * The owner books a creator through the connector: a new one-use free code, then the website's own free-code
 * path (same price, peak, date and clash checks, same confirmation and messages). Without apply it only checks.
 */
export async function createCollabBooking(input: CollabBooking, apply: boolean) {
  const no = (error: string) => ({ ok: false as const, error });
  const read = readParty(input);
  if (!read.ok) return no(read.error);
  const phone = normaliseMobile(input.phone);
  if (!phone) return no("That does not look like a mobile number we can reach.");
  const name = input.name.trim();
  if (name.length < 2) return no("Give the creator's name.");
  const posts = input.posts === undefined ? null : postsNote(input.posts);
  if ((posts?.length ?? 0) > 500) return no("Write the posts, one per line, in 500 characters or fewer.");
  const [plan, settings] = await Promise.all([getRatePlan(), getBookPaySettings()]);
  const now = new Date();
  const quote = priceParty(plan, read.party, settings);
  if (!quote.ok) return no(quote.reason);
  const { checkIn, checkOut, adults, children, pets } = read.party;
  const peak = windowPeakProblem(checkIn, checkOut, plan.peaks);
  if (peak) return no(peak);
  if (clashesWith({ startDate: checkIn, endDate: checkOut }, await readTakenRanges())) return no("Those dates are taken.");
  const summary = { name, phone, checkIn, checkOut, adults, children, pets, posts: postsList(posts), cafeDinner: input.cafeDinner, total: 0 };
  if (!apply) return { ok: true as const, saved: false as const, ...summary };

  if (!(await ensureCouponTables())) return no("Coupon storage is not ready.");
  const nights = nightsOf(checkIn, checkOut).length;
  const coupon = await createCoupon({
    label: `Collab ${name}`.slice(0, 80), kind: "free", value: 0, minNights: nights, maxNights: nights, maxGuests: null, allowPets: pets > 0,
    weekdaysOnly: false, stayFrom: checkIn, stayTo: checkOut, hermesAllowed: false, maxUses: 1, expiresOn: checkOut, cafeDinner: input.cafeDinner,
  });
  let done = false;
  try {
    if (posts) await setCouponPosts(coupon.id, posts);
    const coded = await quoteWithCoupon({ raw: coupon.code, quote, peaks: plan.peaks, today: todayInIndia(now), channel: "web" });
    if (!coded.ok) return no(coded.error);
    const party = { ...read.party, name, phone, email: null, requests: `Collaborator code ${coupon.code} (${coupon.label})` };
    const hold = await startHold(pgStartStore, party, coded.quote, settings, now, todayInIndia(now), coded.use);
    if (!hold.ok) return no(hold.error);
    const found = await findById(hold.paymentRequestId);
    const confirmed = found ? await confirmPaymentRequest(found, { eventDetail: "complimentary stay (booked by the owner through Claude)" }).catch(() => null) : null;
    if (!confirmed?.ok) {
      await cancelByGuest(hold.paymentRequestId, hold.enquiryId).catch(() => undefined);
      return no(confirmed && "error" in confirmed.body ? String(confirmed.body.error) : "Could not confirm the stay.");
    }
    done = true;
    void alertFreeStay(hold.paymentRequestId, coupon.label);
    return { ok: true as const, saved: true as const, reference: hold.reference, code: coupon.code, delivery: confirmed.body.deliverySummary, ...summary };
  } finally {
    // A code whose booking failed must not stay usable.
    if (!done) await setCouponActive(coupon.id, false).catch(() => undefined);
  }
}

async function alertFreeStay(paymentRequestId: string, codeLabel: string): Promise<void> {
  try {
    const found = await findById(paymentRequestId);
    if (!found) return;
    const { enquiry, request } = found;
    const alert = freeStayAlert({
      guestName: enquiry.name,
      reference: request.reference,
      checkIn: enquiry.checkIn,
      checkOut: enquiry.checkOut,
      party: partyText(enquiry.adults, enquiry.children),
      codeLabel,
    });
    await notifyOwner({
      event: "booking_hold",
      ...alert,
      href: `/admin/guests#payment-${paymentRequestId}`,
      dedupeKey: `free-stay:${paymentRequestId}`,
      email: { subject: alert.title, text: alert.body },
    });
  } catch (error) {
    logger.warn({ err: error, paymentRequestId }, "Could not alert the owner about a free-code booking");
  }
}

async function sendSummaryEmails(paymentRequestId: string): Promise<void> {
  try {
    const found = await findById(paymentRequestId);
    if (!found) return;
    const built = await buildBookingSummary(found);
    const party = partyText(found.enquiry.adults, found.enquiry.children);
    const message = bookingSummaryMessages({
      party,
      guestName: found.enquiry.name,
      guestPhone: found.enquiry.phone,
      reference: found.request.reference,
      checkIn: found.enquiry.checkIn,
      checkOut: found.enquiry.checkOut,
      totalPaise: found.request.totalPaise,
      advancePaise: found.request.advancePaise,
      payBy: found.request.holdExpiresAt,
      adminUrl: `${SITE_ORIGIN}/admin/guests#payments`,
    });
    const attachment = built.ok
      ? [{ filename: built.invoice.filename, content: built.invoice.pdf, contentType: "application/pdf" }]
      : undefined;
    const guestEmailed = await sendEmail(found.enquiry.email, message.guest.subject, message.guest.text, attachment);
    // The owner: the app's alert list, a push, and the email as before (Settings decide).
    await notifyOwner({
      event: "booking_hold",
      ...holdAlert({
        party,
        guestName: found.enquiry.name,
        checkIn: found.enquiry.checkIn,
        checkOut: found.enquiry.checkOut,
        advancePaise: found.request.advancePaise,
        payBy: found.request.holdExpiresAt,
      }),
      href: "/admin/guests#payments",
      dedupeKey: `hold:${paymentRequestId}`,
      email: { subject: message.owner.subject, text: message.owner.text, attachments: attachment },
    });
    await logPaymentEvent(paymentRequestId, "summary_sent", guestEmailed ? "Booking summary PDF emailed to the guest" : "Booking summary on the /pay page (no guest email sent)");
  } catch (error) {
    logger.warn({ err: error, paymentRequestId }, "Could not send the booking summary emails");
  }
}

/** What the /pay page shows. Bearer token in the body, never the URL. */
router.post("/book/pay", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (payLimiter(ipOf(req))) {
    res.status(429).json({ error: "Too many requests. Please wait a little and refresh." });
    return;
  }

  const token = req.body?.token;
  if (!looksLikePayToken(token)) {
    res.status(404).json({ error: "This payment link is not valid." });
    return;
  }

  try {
    const found = await findByToken(token);
    if (!found) {
      res.status(404).json({ error: "This payment link is not valid." });
      return;
    }

    const { request, enquiry } = found;
    const now = new Date();
    const live = holdBlocks(request, now);
    const expired = request.status === "awaiting_payment" && !live;
    // Before the coupon tables exist (first boot) there is simply no code.
    const coded = await redemptionFor(db, request.id).catch(() => null);
    const upi = upiDetails();
    // The manual QR is a fallback: hidden unless the owner switches it on, or online payment is down.
    const payable =
      request.status === "awaiting_payment" &&
      live &&
      upi !== null &&
      showManualUpi(manualUpiEnabled(), onlinePaymentMode() !== null && !onlineRecentlyFailed(onlineFailedAt, Date.now()));

    const upiUrl = payable
      ? upiIntentUrl({
          upiId: upi!.id,
          payeeName: upi!.name,
          amountPaise: request.advancePaise,
          note: request.reference,
        })
      : null;

    res.json({
      reference: request.reference,
      status: expired ? "expired" : request.status,
      statusText:
        request.status === "awaiting_payment" && live && onlinePaymentMode() !== null
          ? "Dates held. Pay the advance below to confirm your booking instantly."
          : guestStatusText(request.status, expired),
      guestFirstName: enquiry.name.split(/\s+/)[0],
      checkIn: enquiry.checkIn,
      checkOut: enquiry.checkOut,
      nights: enquiry.checkIn && enquiry.checkOut ? nightsOf(enquiry.checkIn, enquiry.checkOut).length : 0,
      guests: (enquiry.adults ?? 0) + (enquiry.children ?? 0),
      pets: enquiry.pets ?? 0,
      totalPaise: request.totalPaise,
      advancePaise: request.advancePaise,
      balancePaise: request.totalPaise - request.advancePaise,
      // The code this stay was priced with, and whether the guest can still add one here.
      coupon: coded ? { label: coded.label, discountPaise: Math.max(0, coded.listTotalPaise - request.totalPaise) } : null,
      couponOpen: request.status === "awaiting_payment" && live && !request.utr && !coded,
      securityDepositPaise: SECURITY_DEPOSIT_PAISE,
      advancePercent: request.advancePercent,
      holdExpiresAt: request.holdExpiresAt.toISOString(),
      secondsLeft: request.status === "awaiting_payment" ? secondsLeft(request.holdExpiresAt, now) : 0,
      utrSubmitted: Boolean(request.utr),
      // The PDF the guest can download and share from this page right now.
      document: guestDocument(request, enquiry.convertedBookingId, now),
      payee: payable ? { upiId: upi!.id, name: upi!.name } : null,
      // The booking confirmation PDF can be downloaded right here once booked.
      confirmationReady: request.status === "confirmed" && Boolean(enquiry.convertedBookingId),
      // Pay online (UPI, card, net banking) through Cashfree, when switched on.
      onlinePay: request.status === "awaiting_payment" && live && onlinePaymentMode() !== null,
      // Card / net banking convenience fee (0 = none; UPI is always free).
      cardFee:
        request.status === "awaiting_payment" && live && onlinePaymentMode() !== null
          ? await cardFeeFor(request.advancePaise)
          : { feePaise: 0, percent: 0 },
      upiUrl,
      qrSvg: upiUrl
        ? await QRCode.toString(upiUrl, { type: "svg", errorCorrectionLevel: "M", margin: 1 })
        : null,
    });
  } catch (error) {
    if (isNotMigrated(error)) {
      notReady(res);
      return;
    }
    logger.error({ err: error }, "Book & Pay page lookup failed");
    res.status(500).json({ error: "Could not load this payment just now. Please refresh." });
  }
});

/**
 * A code typed on the pay page, for dates already held. The stay is priced again on the
 * server from the held dates and party with the code applied; nothing about money is read
 * from the browser. Codes never stack: the code is refused unless it lowers what the guest
 * already has (a WhatsApp or owner offer can be lower). Bearer token in the body.
 */
router.post("/book/pay/coupon", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (couponLimiter(ipOf(req))) {
    res.status(429).json({ error: "Too many tries. Please wait a little, or WhatsApp us." });
    return;
  }
  const token = req.body?.token;
  if (!looksLikePayToken(token)) {
    res.status(404).json({ error: "This payment link is not valid." });
    return;
  }
  try {
    const found = await findByToken(token);
    if (!found) {
      res.status(404).json({ error: "This payment link is not valid." });
      return;
    }
    const { request, enquiry } = found;
    const read = readParty({ checkIn: enquiry.checkIn, checkOut: enquiry.checkOut, adults: enquiry.adults, children: enquiry.children, pets: enquiry.pets });
    if (!read.ok || request.status !== "awaiting_payment" || !holdBlocks(request, new Date())) {
      res.status(410).json({ error: "This booking is no longer waiting for payment. Please refresh the page." });
      return;
    }
    const [plan, settings] = await Promise.all([getRatePlan(), getBookPaySettings()]);
    const listed = priceParty(plan, read.party, settings);
    if (!listed.ok) {
      res.status(422).json({ error: "That code can't be applied to this stay." });
      return;
    }
    const now = new Date();
    const coupon = await quoteWithCoupon({ raw: req.body?.coupon, quote: listed, peaks: plan.peaks, today: todayInIndia(now), channel: "web" });
    if (!coupon.ok) {
      res.status(422).json({ error: coupon.error });
      return;
    }
    const applied = await applyCouponToHold({
      paymentRequestId: request.id,
      coupon: { id: coupon.coupon.id, code: coupon.coupon.code, label: coupon.coupon.label, listTotalPaise: coupon.use.listTotalPaise },
      totalPaise: coupon.quote.totalPaise,
      advancePaise: coupon.quote.advancePaise,
      now,
    });
    if (!applied.ok) {
      res.status(422).json({ error: applied.error });
      return;
    }
    logger.info({ paymentRequestId: request.id, couponId: coupon.coupon.id }, "Coupon code added on the pay page");

    // A free stay has nothing to pay: it is confirmed now, exactly as a free code on the booking form is
    // (same confirmation, ID request and deposit messages). If that fails, the hold goes back to its old price.
    if (coupon.quote.totalPaise === 0) {
      const fresh = await findById(request.id);
      const done = fresh ? await confirmPaymentRequest(fresh, { eventDetail: "complimentary stay (collaborator code)" }).catch(() => null) : null;
      if (!done?.ok) {
        await undoCouponOnHold({ paymentRequestId: request.id, totalPaise: request.totalPaise, advancePaise: request.advancePaise, reason: "Free-stay code taken back: the stay could not be confirmed" });
        logger.error({ paymentRequestId: request.id, status: done?.status }, "Free code on the pay page: could not confirm the stay");
        res.status(done ? done.status : 500).json({ error: "We could not confirm the complimentary stay just now. Your dates are still held. Please try again or WhatsApp us." });
        return;
      }
      void alertFreeStay(request.id, coupon.coupon.label);
      res.json({ ok: true, label: coupon.coupon.label, discountPaise: coupon.discountPaise, confirmed: true });
      return;
    }

    res.json({ ok: true, label: coupon.coupon.label, discountPaise: coupon.discountPaise });
  } catch (error) {
    if (isNotMigrated(error)) {
      notReady(res);
      return;
    }
    logger.error({ err: error }, "Pay page coupon failed");
    res.status(500).json({ error: "Could not apply the code just now. Please try again." });
  }
});

/**
 * The guest's PDF: the booking SUMMARY (payment pending, QR for the advance)
 * while the dates are held, or the booking CONFIRMATION once confirmed.
 * Same bearer token and limits as /book/pay; never cached.
 */
router.post("/book/pay/document", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (payLimiter(ipOf(req))) {
    res.status(429).json({ error: "Too many requests. Please wait a little and try again." });
    return;
  }
  const token = req.body?.token;
  if (!looksLikePayToken(token)) {
    res.status(404).json({ error: "This payment link is not valid." });
    return;
  }
  try {
    const found = await findByToken(token);
    if (!found) {
      res.status(404).json({ error: "This payment link is not valid." });
      return;
    }
    const kind = guestDocument(found.request, found.enquiry.convertedBookingId, new Date());
    if (!kind) {
      res.status(410).json({ error: "This hold has expired, so there is no booking document. Please book again or WhatsApp us." });
      return;
    }
    const built =
      kind === "confirmation"
        ? await buildConfirmation(found.enquiry.convertedBookingId!)
        : await buildBookingSummary(found);
    if (!built.ok) {
      res.status(built.status).json({ error: built.error });
      return;
    }
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${built.invoice.filename.replace(/[^\w.-]+/g, "-")}"`,
      "X-Content-Type-Options": "nosniff",
    });
    res.send(Buffer.from(built.invoice.pdf));
  } catch (error) {
    logger.error({ err: error }, "Book & Pay document failed");
    res.status(500).json({ error: "Could not make the PDF just now. Please try again." });
  }
});

router.post("/book/pay/utr", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (utrLimiter(ipOf(req))) {
    res.status(429).json({ error: "Too many attempts. Please WhatsApp us the payment screenshot instead." });
    return;
  }

  const token = req.body?.token;
  if (!looksLikePayToken(token)) {
    res.status(404).json({ error: "This payment link is not valid." });
    return;
  }

  const utr = normaliseUtr(req.body?.utr);
  if (!utr) {
    res.status(400).json({ error: "The UPI transaction ID (UTR) is the 12-digit number in your UPI app's payment details." });
    return;
  }

  let screenshot: { bytes: Buffer; mime: string } | null = null;
  if (req.body?.screenshot) {
    const checked = checkScreenshot(req.body.screenshot ?? {});
    if (!checked.ok) {
      res.status(400).json({ error: checked.reason });
      return;
    }
    screenshot = { bytes: checked.bytes, mime: checked.mime };
  }

  try {
    const found = await findByToken(token);
    if (!found) {
      res.status(404).json({ error: "This payment link is not valid." });
      return;
    }

    const result = await submitUtr(found.request.id, utr, screenshot);
    if (!result.ok) {
      const message = {
        duplicate_utr: "That transaction ID has already been used for another booking. Please check it, or WhatsApp us the screenshot.",
        not_awaiting: "This booking is no longer waiting for payment.",
        expired: "This hold expired before the payment details arrived. If you have paid, please WhatsApp us the screenshot and we will sort it out.",
      }[result.reason];
      res.status(result.reason === "duplicate_utr" ? 409 : 410).json({ error: message });
      return;
    }

    await logPaymentEvent(result.request.id, "utr_submitted", `UTR ${utr}${screenshot ? " + screenshot" : ""}`);
    logger.info({ paymentRequestId: result.request.id }, "Book & Pay UTR submitted");

    // Tell the owner now. Neither channel failing changes the guest's answer.
    const alert = ownerUtrAlert({
      party: partyText(found.enquiry.adults, found.enquiry.children),
      guestName: found.enquiry.name,
      guestPhone: found.enquiry.phone,
      reference: result.request.reference,
      checkIn: found.enquiry.checkIn,
      checkOut: found.enquiry.checkOut,
      advancePaise: result.request.advancePaise,
      utr,
      hasScreenshot: Boolean(screenshot),
      decideBy: result.request.holdExpiresAt,
      adminUrl: `${SITE_ORIGIN}/admin/guests#payments`,
    });
    void (async () => {
      await notifyOwner({
        event: "payment_submitted",
        ...utrAlert({
          party: partyText(found.enquiry.adults, found.enquiry.children),
          guestName: found.enquiry.name,
          checkIn: found.enquiry.checkIn,
          checkOut: found.enquiry.checkOut,
          advancePaise: result.request.advancePaise,
          utr,
          hasScreenshot: Boolean(screenshot),
        }),
        href: `/admin/guests#payment-${result.request.id}`,
        dedupeKey: `utr:${result.request.id}:${utr}`,
        email: { subject: alert.subject, text: alert.text },
      });
      // Owner notifications route through notifyOwner's Telegram + owner-app channels.
      // Guest and caretaker WhatsApp traffic remains unchanged.
    })();

    res.json({
      status: "submitted",
      statusText: guestStatusText("submitted", false),
    });
  } catch (error) {
    logger.error({ err: error }, "Book & Pay UTR submission failed");
    res.status(500).json({ error: "Could not save that just now. Please try again." });
  }
});

/** The booking confirmation PDF, for the guest on /pay. Bearer token in the body. */
router.post("/book/pay/confirmation", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (payLimiter(ipOf(req))) {
    res.status(429).json({ error: "Too many requests. Please wait a little and try again." });
    return;
  }
  const token = req.body?.token;
  if (!looksLikePayToken(token)) {
    res.status(404).json({ error: "This payment link is not valid." });
    return;
  }
  try {
    const found = await findByToken(token);
    const bookingId = found?.enquiry.convertedBookingId ?? null;
    if (!found || found.request.status !== "confirmed" || !bookingId) {
      res.status(404).json({ error: "The confirmation is ready once your booking is confirmed." });
      return;
    }
    const built = await buildConfirmation(bookingId);
    if (!built.ok) {
      res.status(built.status).json({ error: built.error });
      return;
    }
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${built.invoice.filename}"`,
      "X-Content-Type-Options": "nosniff",
    });
    res.send(Buffer.from(built.invoice.pdf));
  } catch (error) {
    logger.error({ err: error }, "Could not build the confirmation PDF for the guest");
    res.status(500).json({ error: "Could not prepare the PDF just now. It has also been sent to you by WhatsApp or email." });
  }
});

/** The guest cancels an unpaid hold from the payment page. Bearer token in the body. */
router.post("/book/pay/cancel", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (cancelLimiter(ipOf(req))) {
    res.status(429).json({ error: "Too many attempts. Please call us." });
    return;
  }
  const token = req.body?.token;
  if (!looksLikePayToken(token)) {
    res.status(404).json({ error: "This payment link is not valid." });
    return;
  }
  try {
    const found = await findByToken(token);
    if (!found) {
      res.status(404).json({ error: "This payment link is not valid." });
      return;
    }
    if (!(await cancelByGuest(found.request.id, found.enquiry.id))) {
      res.status(409).json({ error: "This booking can no longer be cancelled here: a payment is already on its way. Please call us." });
      return;
    }
    res.json({ ok: true });
  } catch (error) {
    logger.error({ err: error }, "Guest cancel failed");
    res.status(500).json({ error: "Could not cancel just now. Please try again, or call us." });
  }
});

/* --------------------------- pay online (Cashfree) ---------------------- */

const checkoutLimiter = createLimiter(20, HOUR);

// When the gateway last failed to open a checkout (process memory): the manual QR shows for a while after.
// shortcut: resets on deploy and is per instance; fine with one api-server instance.
let onlineFailedAt: number | null = null;

/** Opens a Cashfree checkout for the advance. Bearer token in the body. */
router.post(["/book/pay/order", "/book/pay/cashfree/order"], async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (checkoutLimiter(ipOf(req))) {
    res.status(429).json({ error: "Too many attempts. Please pay by UPI below, or call us." });
    return;
  }
  const token = req.body?.token;
  if (!looksLikePayToken(token)) {
    res.status(404).json({ error: "This payment link is not valid." });
    return;
  }
  try {
    const found = await findByToken(token);
    if (!found) {
      res.status(404).json({ error: "This payment link is not valid." });
      return;
    }
    // "upi" (free) or "card" (cards + net banking, with the convenience fee).
    const result = await startCheckout(found, checkoutMethod(req.body?.method));
    if (!result.ok) {
      if (result.status >= 500) onlineFailedAt = Date.now();
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({
      paymentSessionId: result.paymentSessionId,
      orderId: result.orderId,
      mode: result.mode,
      feePaise: result.feePaise,
      amountPaise: result.amountPaise,
      ...(result.razorpay ? { provider: "razorpay", razorpay: result.razorpay } : { provider: "cashfree" }),
    });
  } catch (error) {
    if (error instanceof RazorpayError && error.status === 401) {
      logger.error("Razorpay rejected the API keys");
      onlineFailedAt = Date.now();
      res.status(401).json({ error: "Online payment is not available just now. Please pay by UPI below." });
      return;
    }
    if (isNotMigrated(error)) {
      res.status(503).json({ error: "Online payment is not switched on yet. Please pay by UPI below." });
      return;
    }
    logger.error({ err: error }, "Could not open a Cashfree checkout");
    onlineFailedAt = Date.now();
    res.status(502).json({ error: "Online payment is not available just now. Please pay by UPI below, or try again in a minute." });
  }
});

/**
 * The guest is back from the checkout. Asks Cashfree (never the URL) what
 * happened, and books the stay if it was paid. Bearer token in the body.
 */
router.post("/book/pay/cashfree/verify", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (payLimiter(ipOf(req))) {
    res.status(429).json({ error: "Too many requests. Please wait a little and refresh." });
    return;
  }
  const token = req.body?.token;
  const orderId = req.body?.orderId;
  if (!looksLikePayToken(token) || !looksLikeOrderId(orderId)) {
    res.status(400).json({ error: "This payment link is not valid." });
    return;
  }
  try {
    const [found, order] = await Promise.all([findByToken(token), findOrder(orderId)]);
    if (!found || !order || order.paymentRequestId !== found.request.id) {
      res.status(404).json({ error: "We could not find that payment. If money has left your account, please call us." });
      return;
    }
    const result = await settleOrder(orderId, "return page");
    res.json({ status: result.status });
  } catch (error) {
    logger.error({ err: error }, "Cashfree verify failed");
    res.status(502).json({ error: "We could not check the payment just now. If money has left your account, it is safe: we will confirm shortly." });
  }
});

/**
 * Razorpay's checkout handler hands back order id, payment id and signature.
 * The signature (HMAC-SHA256 of order|payment with our secret) must match
 * before anything happens; then settleOrder still asks Razorpay's API for the
 * order, so the booking is only made on Razorpay's own word.
 */
router.post("/book/pay/razorpay/verify", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (payLimiter(ipOf(req))) {
    res.status(429).json({ error: "Too many requests. Please wait a little and refresh." });
    return;
  }
  const { token, orderId, razorpay_order_id: rzpOrderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body ?? {};
  if (
    !looksLikePayToken(token) ||
    !looksLikeOrderId(orderId) ||
    typeof rzpOrderId !== "string" ||
    typeof paymentId !== "string" ||
    typeof signature !== "string"
  ) {
    res.status(400).json({ error: "The payment details are incomplete. If money has left your account, please call us." });
    return;
  }
  const config = razorpayConfig();
  try {
    const [found, order] = await Promise.all([findByToken(token), findOrder(orderId)]);
    if (!config || !found || !order || order.paymentRequestId !== found.request.id || order.cfOrderId !== rzpOrderId) {
      res.status(404).json({ error: "We could not find that payment. If money has left your account, please call us." });
      return;
    }
    if (!razorpaySignatureValid(rzpOrderId, paymentId, signature, config.keySecret)) {
      logger.warn({ orderId }, "Razorpay signature mismatch");
      res.status(400).json({ error: "We could not verify that payment. If money has left your account, please call us." });
      return;
    }
    const result = await settleOrder(orderId, "checkout");
    res.json({ status: result.status });
  } catch (error) {
    logger.error({ err: error }, "Razorpay verify failed");
    res.status(502).json({ error: "We could not check the payment just now. If money has left your account, it is safe: we will confirm shortly." });
  }
});

/**
 * Cashfree's server-to-server notification. The signature is checked over
 * the raw bytes (app.ts keeps them for this path); the order is then fetched
 * from Cashfree's API before anything is believed.
 */
router.post("/book/cashfree/webhook", async (req, res) => {
  const config = cashfreeConfig();
  if (!config) {
    res.status(503).json({ error: "Not configured" });
    return;
  }
  const check = verifyWebhook({
    timestamp: req.get("x-webhook-timestamp") ?? undefined,
    signature: req.get("x-webhook-signature") ?? undefined,
    rawBody: (req as unknown as { rawBody?: Buffer }).rawBody,
    key: config.webhookKey,
    now: new Date(),
  });
  if (!check.ok) {
    logger.warn({ reason: check.reason }, "Cashfree webhook refused");
    res.status(401).json({ error: "Invalid signature" });
    return;
  }

  const orderId = orderIdFromWebhook(req.body);
  // Answer at once; Cashfree retries anything slow. The work is idempotent.
  res.json({ ok: true });
  if (!orderId) return;
  void settleOrder(orderId, "webhook").catch((error) => {
    logger.error({ err: error, orderId }, "Cashfree webhook processing failed; the reconciler will retry");
  });
});

/* -------------------------------- admin -------------------------------- */

function idParam(raw: unknown): string | null {
  return typeof raw === "string" && /^[0-9a-f-]{36}$/i.test(raw) ? raw : null;
}

router.get("/admin/book-pay", requireAdmin, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const [settings, rows] = await Promise.all([getBookPaySettings(), listForAdmin()]);
    const online = await gatewayInfoFor(rows.map((row) => row.id)).catch(() => new Map());
    const now = new Date();
    const plan = await getRatePlan().catch(() => null);
    // What the cancellation policy would refund if the guest cancelled today,
    // so the owner's Refund button starts from the policy, not from a guess.
    const policyRefundFor = (row: (typeof rows)[number], paid: { amountPaise: number; feePaise?: number } | null) => {
      if (!paid || !row.checkIn || !row.checkOut) return null;
      const peak = plan ? minimumStay(plan, nightsOf(row.checkIn, row.checkOut)) !== null : false;
      return cancellationRefund({
        checkIn: row.checkIn,
        cancelledAt: now,
        paidPaise: paid.amountPaise - (paid.feePaise ?? 0),
        peak,
      });
    };
    res.json({
      settings,
      upiReady: upiDetails() !== null,
      onlinePayment: onlinePaymentMode(),
      payments: rows.map((row) => ({
        ...row,
        online: online.get(row.id) ?? null,
        policyRefund: policyRefundFor(row, online.get(row.id) ?? null),
        overdue: row.status === "submitted" && now >= row.holdExpiresAt,
        // For an expired hold the guest was not told about automatically.
        rebookWhatsappUrl:
          row.status === "expired" && !row.expiryNotifiedAt
            ? waLink(
                row.guestPhone,
                expiredMessage({
                  guestName: row.guestName,
                  checkIn: row.checkIn,
                  checkOut: row.checkOut,
                  rebookUrl: `${SITE_ORIGIN}/#booking`,
                }).text,
              )
            : null,
      })),
    });
  } catch (error) {
    if (isNotMigrated(error)) {
      res.json({ settings: await getBookPaySettings(), upiReady: upiDetails() !== null, payments: [], migrationNeeded: true });
      return;
    }
    throw error;
  }
});

router.put("/admin/book-pay/settings", requireAdmin, async (req, res) => {
  const settings: BookPaySettings = {
    advancePercent: Number(req.body?.advancePercent),
    holdMinutes: Number(req.body?.holdMinutes),
    cardFeePercent: req.body?.cardFeePercent === undefined ? 0 : Number(req.body?.cardFeePercent),
    // A client that doesn't send the offer cap (e.g. the owner app) keeps the saved one.
    agentOfferMaxPercent:
      req.body?.agentOfferMaxPercent === undefined
        ? (await getBookPaySettings()).agentOfferMaxPercent ?? 0
        : Number(req.body?.agentOfferMaxPercent),
  };
  const problem = settingsProblem(settings);
  if (problem) {
    res.status(400).json({ error: problem });
    return;
  }
  await saveBookPaySettings(settings);
  res.json({ settings });
});

router.get("/admin/book-pay/:id/screenshot", requireAdmin, async (req, res) => {
  const id = idParam(req.params.id);
  const shot = id ? await getScreenshot(id) : null;
  if (!shot) {
    res.status(404).json({ error: "No screenshot." });
    return;
  }
  // Bytes were checked against their type on upload; still never sniffed,
  // never scripted, never cached.
  res.set({
    "Content-Type": shot.mime,
    "Content-Disposition": "inline",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; img-src 'self'; sandbox",
    "Cache-Control": "no-store, private",
  });
  res.send(shot.bytes);
});

/**
 * Confirm: exactly what the owner would otherwise click by hand —
 * advance-received, then convert — so the booking is created by the same
 * code as every other converted enquiry (lib/book-pay-confirm.ts, shared
 * with automatic confirmation after an online payment).
 */
router.post("/admin/book-pay/:id/confirm", requireAdmin, async (req, res) => {
  const id = idParam(req.params.id);
  const found = id ? await findById(id) : null;
  if (!found) {
    res.status(404).json({ error: "That payment no longer exists." });
    return;
  }
  const outcome = await confirmPaymentRequest(found, { force: req.body?.force === true });
  if (!outcome.ok) {
    res.status(outcome.status).json(outcome.body);
    return;
  }
  res.json(outcome.body);
});

/** Refund (part of) an online payment through Cashfree. */
router.post("/admin/book-pay/:id/refund", requireAdmin, async (req, res) => {
  const id = idParam(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid payment id." });
    return;
  }
  const amountPaise = Number(req.body?.amountPaise);
  try {
    const outcome = await refundOnline(id, Number.isFinite(amountPaise) ? Math.round(amountPaise) : null, text(req.body?.note, 100));
    if (!outcome.ok) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }
    res.json(outcome);
  } catch (error) {
    if (error instanceof CashfreeError) {
      res.status(502).json({ error: `Cashfree refused the refund: ${error.message}` });
      return;
    }
    throw error;
  }
});

router.post("/admin/book-pay/:id/reject", requireAdmin, async (req, res) => {
  const id = idParam(req.params.id);
  const reason = text(req.body?.reason, 300);
  if (!id) {
    res.status(400).json({ error: "Invalid payment id." });
    return;
  }
  if (!reason) {
    res.status(400).json({ error: "Add a short reason — it is kept with the record." });
    return;
  }

  const updated = await setDecision(id, "rejected", reason);
  if (!updated) {
    res.status(409).json({ error: "This payment has already been decided." });
    return;
  }

  // Dates are free from this moment: holds are derived from status.
  await setEnquiryStatus(updated.enquiryId, "closed");
  await logPaymentEvent(id, "rejected", reason);
  logger.info({ paymentRequestId: id }, "Book & Pay payment rejected");

  res.json({ status: "rejected" });
});

/** The owner sent the "hold expired" message by hand from the console. */
router.post("/admin/book-pay/:id/expiry-notified", requireAdmin, async (req, res) => {
  const id = idParam(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid payment id." });
    return;
  }
  await markExpiryNotified(id);
  await logPaymentEvent(id, "expiry_notified", "Sent by the owner on WhatsApp");
  res.json({ ok: true });
});

export default router;
