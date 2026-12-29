/**
 * The owner's Settings console: everyday toggles, contacts and alert routing,
 * edited from the web console or the phone app without a redeploy.
 *
 * Pure rules. The stored document lives in app_settings under one key
 * (owner-settings.ts). Every field is optional in storage: an unset field
 * falls back to its Railway variable, then to the old built-in default, so
 * deploying this changes nothing until the owner saves a value.
 *
 * Deliberately NOT here: anything that moves money or grants access (UPI ID,
 * admin password, session secret, WhatsApp/mail/API keys). Those stay Railway
 * variables, and the console only shows whether each one is set.
 */

export const OWNER_SETTINGS_KEY = "owner.settings";

export type WhatsappMode = "manual" | "api";

/** Everything the owner can be alerted about. Push wiring arrives in Phase 3. */
export const OWNER_EVENTS = [
  "booking_hold",
  "booking_confirmed",
  "payment_submitted",
  "enquiry",
  "ota_booking",
  "ota_cancellation",
  "checkin_tomorrow",
  "message_draft",
  "message_failed",
  "documents_uploaded",
  "invoice_check_failed",
  "review_received",
  "guest_feedback",
  "ops_incident",
  "guest_wants_host",
  "instagram_dm",
  "guest_phone_needed",
  "guest_sos",
  "collab_posts_overdue",
] as const;
export type OwnerEvent = (typeof OWNER_EVENTS)[number];

/** How each alert is named in Settings, and whether it is on until the owner says otherwise. */
export const OWNER_EVENT_INFO: Record<OwnerEvent, { label: string; description: string; push: boolean; email: boolean }> = {
  booking_hold: { label: "New booking, payment pending", description: "A guest held dates on the website and has the QR to pay.", push: true, email: true },
  booking_confirmed: { label: "New booking confirmed", description: "A booking has been confirmed after payment or owner action.", push: true, email: false },
  payment_submitted: { label: "Payment to confirm", description: "A guest says they have paid and sent the UPI reference.", push: true, email: true },
  enquiry: { label: "New enquiry", description: "An enquiry was added (you, or WhatsApp).", push: true, email: false },
  ota_booking: { label: "New OTA booking", description: "Booking.com, Airbnb or MakeMyTrip booked or closed nights.", push: true, email: false },
  ota_cancellation: { label: "Booking cancelled", description: "A booking was cancelled on any channel.", push: true, email: false },
  checkin_tomorrow: { label: "Check-in tomorrow", description: "Every evening at 6 pm, for guests arriving the next day.", push: true, email: false },
  message_draft: { label: "WhatsApp messages to send", description: "Guest messages are waiting for you to approve or send.", push: true, email: false },
  message_failed: { label: "WhatsApp message failed", description: "A message to a guest could not be delivered.", push: true, email: true },
  documents_uploaded: { label: "Guest ID uploaded", description: "A guest uploaded their ID before arrival.", push: true, email: false },
  invoice_check_failed: { label: "Invoices failing", description: "The hourly test of the invoice and confirmation PDFs failed, or recovered.", push: true, email: true },
  review_received: { label: "New Google review", description: "A new review, with a reply drafted for you.", push: true, email: true },
  guest_feedback: { label: "Complaints & suggestions book", description: "A guest wrote in the online complaints & suggestions book.", push: true, email: true },
  guest_wants_host: { label: "Guest wants you on WhatsApp", description: "The WhatsApp assistant handed a guest over to you (a request for a person, a complaint, a refund or change, or it could not reply). Open the WhatsApp inbox and take over.", push: true, email: true },
  instagram_dm: { label: "New Instagram message", description: "A guest messaged the Instagram account. The alert names no text and no guest.", push: true, email: false },
  guest_phone_needed: { label: "Get a MakeMyTrip guest's number", description: "Urgent, even in quiet hours: a MakeMyTrip stay is 24 hours from check-in and has no guest number yet. Repeats every 2 hours until you add it with Ryan's /phone or check-in passes.", push: true, email: false },
  guest_sos: { label: "Guest pressed SOS", description: "Always on and urgent, even in quiet hours: a staying guest pressed the SOS button on their stay page. Call them now.", push: true, email: true },
  collab_posts_overdue: { label: "Collab posts not received", description: "The day after a collab guest's posts were due (7 days after check-out), if you haven't marked them received under Collaborator codes. The guest got 3 reminders by then.", push: true, email: false },
  ops_incident: { label: "System problem", description: "The database, a background job or the WhatsApp outbox stopped working, recovered, or is still broken (daily).", push: true, email: true },
};

export type StoredOwnerSettings = {
  alertEmail?: string | null;
  ownerWhatsapp?: string | null;
  caretakerWhatsapp?: string | null;
  /** How messages to the caretaker greet her, and how they are signed. */
  caretakerName?: string | null;
  ownerSignature?: string | null;
  /** Quiet hours for phone alerts (IST, "HH:MM"): alerts still arrive, without sound. */
  quietHours?: { start: string; end: string } | null;
  whatsappAutoreply?: boolean | null;
  /** The pay page's manual UPI option (QR + transaction ID). Off: shown only while online payment is down. */
  manualUpi?: boolean | null;
  /** What Hermes may do alone on WhatsApp. Both default ON (live behaviour); the server refuses the action when off. */
  hermesHold?: boolean | null;
  hermesOffers?: boolean | null;
  /** Auto-reply to old inbox chats and try to convert. Default OFF; ships unticked. */
  hermesAutoConvert?: boolean | null;
  /** Allow Hermes to propose creator collab deals for owner Telegram approval. Default OFF. */
  hermesCollab?: boolean | null;
  /** Hermes makes the hosting offer to creators itself and handles counters (needs hermesCollab). Default OFF. */
  hermesCollabOffer?: boolean | null;
  /** Hold a guest's scheduled WhatsApp messages while the owner has their chat, and hand chats back on their own. Default OFF. */
  waTakeoverHold?: boolean | null;
  /** Hard ceilings for Hermes-proposed creator collaborations (never shown to guests). */
  collabCeilings?: Partial<CollabCeilings> | null;
  /** Nemotron for enquiry small talk. Default OFF: the only switch that starts off. */
  hermesNemotron?: boolean | null;
  /** Instagram DM owner alert. Default OFF; the bot never replies on Instagram. */
  instagram?: boolean | null;
  /** Hermes answers Instagram DMs by itself. Default OFF; needs `instagram` on too. */
  hermesInstagram?: boolean | null;
  /** Fail over Instagram DMs from Nemotron to Claude API on error/escalate. Default OFF (Nemotron-only). */
  hermesInstagramClaudeFailover?: boolean | null;
  /** Instagram DMs answered by the same engine as WhatsApp (house rules, NVIDIA limits, Claude backup). Default OFF. */
  hermesInstagramShared?: boolean | null;
  /** Hermes reads each guest's case file (stay, deposit, the chat with the host's replies) before every reply. Default OFF. */
  hermesCaseFile?: boolean | null;
  /** One thread per guest request (booking, early check-in, refund...) across WhatsApp and Instagram. Default OFF. */
  hermesGuestThreads?: boolean | null;
  hermesGeminiFirst?: boolean | null;
  whatsappMode?: WhatsappMode | null;
  /** Guest messages that go out by themselves; every other kind waits for approval. */
  whatsappAutoSend?: AutoSendKind[] | null;
  /** Kinds that existed when the owner last saved the list above; a kind added to the code later starts ticked (owner, 8 Dec 2026). */
  whatsappAutoSendKnown?: AutoSendKind[];
  pushEvents?: Partial<Record<OwnerEvent, boolean>>;
  emailEvents?: Partial<Record<OwnerEvent, boolean>>;
};

/** Check-out day message, India time (Sourja, 29 Dec 2026). The console text below and scheduleFor both read it. */
export const CHECKOUT_MESSAGE_HOUR = 7;

/**
 * Fixed, template-only booking messages the owner may let go out without
 * approval. Review requests, marketing and anything AI-written always wait.
 */
export const AUTO_SEND_KINDS = ["booking_confirmed", "checkin_reminder", "checkin_welcome", "checkout_today", "dates_available", "enquiry_quote", "review_request", "verification_reminder", "booking_received", "checkin_deposit", "deposit_refunded", "balance_due", "collab_welcome", "collab_cafe_dinner", "collab_deliverables"] as const;
export type AutoSendKind = (typeof AUTO_SEND_KINDS)[number];
/** What the old WHATSAPP_REQUIRE_APPROVAL=false switch covered. Kinds added later go out by themselves only once ticked in the console. */
/** The kinds that existed before the owner asked for new ones to start ticked. */
const LEGACY_KNOWN_KINDS: readonly AutoSendKind[] = ["booking_confirmed", "checkin_reminder", "checkin_welcome", "checkout_today", "dates_available", "enquiry_quote", "review_request", "verification_reminder"];
const RAILWAY_AUTO_SEND_KINDS: readonly AutoSendKind[] = ["booking_confirmed", "checkin_reminder", "checkout_today"];
export const AUTO_SEND_INFO: Record<AutoSendKind, { label: string; description: string }> = {
  booking_confirmed: { label: "Confirmation PDF", description: "Once you verify the guests' ID: the booking confirmation PDF with the house rules. Website guests already got a payment confirmation with an Upload ID button the moment they paid." },
  checkin_reminder: { label: "Arrival reminder", description: "The day before check-in at 10 am: directions and the caretaker's number." },
  checkin_welcome: { label: "Check-in welcome", description: "Check-in day at 12 noon, with the Wi-Fi poster PDF (Wi-Fi QR code, contact numbers) and the house rules. Waits for ID verification." },
  checkout_today: { label: "Checkout reminder", description: `On check-out day at ${CHECKOUT_MESSAGE_HOUR} am: call the caretaker so the villa is checked and the security deposit refunded smoothly.` },
  booking_received: { label: "Booking received", description: "Retired: the booking confirmation PDF is the first message every new booking gets, so this one is no longer sent." },
  checkin_deposit: { label: "Check-in day: pay deposit", description: "Check-in day at 9 am (after ID is verified): welcome and a Pay deposit button for the refundable ₹2,500, repeated every 3 hours that day until it is paid. The Wi-Fi and contacts welcome waits until the deposit is paid. Needs WHATSAPP_DEPOSIT_TEMPLATES=on and the Meta template rk_checkin_deposit approved." },
  balance_due: { label: "Balance reminder", description: "Website and direct stays that still owe part of the total: 10 am the day before check-in, 2 pm on check-in day, 7 pm each evening of the stay and 8 am on check-out day, each with a fresh confirmation PDF whose UPI QR is for the amount still due. Stops once the payment is recorded. Needs BALANCE_REMINDERS=on and the Meta template rk_balance_due approved." },
  collab_welcome: { label: "Collab guest: check-in note", description: "Stays booked with a collab code only: once check-in is completed (right after the check-in welcome, so ID verified and deposit paid): dinner at Cafe Soi on the house for everyone in the booking (one evening) and the posts they agreed to, with the due date. Only the posts where the dinner is off for the code. Needs COLLAB_MESSAGES=on and the Meta template rk_collab_welcome approved." },
  collab_cafe_dinner: { label: "Collab guest: note to Cafe Soi", description: "Stays booked with a collab code only: once check-in is completed (right after the check-in welcome): tells Cafe Soi the guest's name, dates, reference and party size, and that one dinner for the whole party is billed to you. Not sent where the dinner is off for the code. Goes to COLLAB_CAFE_PHONE, or the café number on the website. Needs COLLAB_MESSAGES=on and the Meta template rk_collab_cafe_dinner approved." },
  collab_deliverables: { label: "Collab guest: post reminders", description: "Stays booked with a collab code only: 11 am the day after check-out, on day 5 and on day 7 (the due day), until you mark the posts received under Collaborator codes. On day 8 you get a Telegram alert instead. Needs COLLAB_MESSAGES=on and the Meta template rk_collab_deliverables approved." },
  deposit_refunded: { label: "Deposit refunded", description: "After you approve the refund in Ryan and Razorpay has processed it: tells the guest the refundable ₹2,500 is on its way back to their original payment method. Needs WHATSAPP_DEPOSIT_TEMPLATES=on and the Meta template rk_deposit_refunded approved." },
  verification_reminder: {
    label: "ID verification reminder",
    description: "Right after payment, then at 10 am, 3 pm and 8 pm in the 48 hours before the 12 noon check-in (the last on the evening before), while the guests' ID is not yet verified, with a fresh upload link. The arrival reminder and check-in welcome wait until you verify the ID, then go out by themselves.",
  },
  enquiry_quote: {
    label: "Enquiry quote",
    description: "The moment a website enquiry arrives with dates and party size: the rate-card price, the booking link and UPI, and the dates held 2 hours. Agreed prices and discounts still come from you.",
  },
  review_request: {
    label: "Google review request",
    description: "Every guest, OTA stays included, goes out by itself whether or not this is ticked (your rule, 22 Dec 2026): after check-out and the deposit refund notice, in the pet, 1-night or general wording, then up to 2 reminders two days apart at 6 pm. Stops for a reply, a Google review, STOP or an issue you flagged.",
  },
  dates_available: {
    label: "Dates free again",
    description: "When dates an enquiry asked for come free (a cancellation, a released block), the first guest who asked gets the price and a Book button, and the dates are held 2 hours.",
  },
};

/** Built-in defaults the code used before this console existed. */
export const DEFAULT_OWNER_WHATSAPP = "+91 62903 99165";
export const DEFAULT_CARETAKER_WHATSAPP = "+91 78726 85558";
export const DEFAULT_OWNER_SIGNATURE = "Sourja Mukherjee";

export type Env = Record<string, string | undefined>;

export type SettingSource = "console" | "railway" | "default";
export type Resolved<T> = { value: T; source: SettingSource };

function fromEnv(env: Env, name: string): string | null {
  const value = env[name]?.trim();
  return value ? value : null;
}

export function resolveAlertEmail(stored: StoredOwnerSettings, env: Env): Resolved<string | null> {
  if (stored.alertEmail) return { value: stored.alertEmail, source: "console" };
  const railway = fromEnv(env, "OWNER_ALERT_EMAIL");
  // null here means "the connected mailbox itself", decided by ownerEmail().
  return railway ? { value: railway, source: "railway" } : { value: null, source: "default" };
}

export function resolveOwnerWhatsapp(stored: StoredOwnerSettings, env: Env): Resolved<string> {
  if (stored.ownerWhatsapp) return { value: stored.ownerWhatsapp, source: "console" };
  const railway = fromEnv(env, "OWNER_WHATSAPP_NUMBER");
  return railway ? { value: railway, source: "railway" } : { value: DEFAULT_OWNER_WHATSAPP, source: "default" };
}

export function resolveCaretakerWhatsapp(stored: StoredOwnerSettings, env: Env): Resolved<string> {
  if (stored.caretakerWhatsapp) return { value: stored.caretakerWhatsapp, source: "console" };
  const railway = fromEnv(env, "CARETAKER_WHATSAPP");
  return railway ? { value: railway, source: "railway" } : { value: DEFAULT_CARETAKER_WHATSAPP, source: "default" };
}

/** A person's name as typed: trimmed, single-spaced, no control characters or WhatsApp formatting marks. */
export function cleanPersonName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f*_~`]/g, "").replace(/\s+/g, " ").trim();
  return name.length >= 2 && name.length <= 60 ? name : null;
}

export function resolveCaretakerName(stored: StoredOwnerSettings): Resolved<string | null> {
  return stored.caretakerName ? { value: stored.caretakerName, source: "console" } : { value: null, source: "default" };
}

export function resolveOwnerSignature(stored: StoredOwnerSettings): Resolved<string> {
  return stored.ownerSignature
    ? { value: stored.ownerSignature, source: "console" }
    : { value: DEFAULT_OWNER_SIGNATURE, source: "default" };
}

export function resolveAutoreply(stored: StoredOwnerSettings, env: Env): Resolved<boolean> {
  if (typeof stored.whatsappAutoreply === "boolean") return { value: stored.whatsappAutoreply, source: "console" };
  const railway = env["WHATSAPP_AUTOREPLY_ENABLED"];
  return railway !== undefined ? { value: railway === "true", source: "railway" } : { value: false, source: "default" };
}

export function resolveManualUpi(stored: StoredOwnerSettings): Resolved<boolean> {
  return typeof stored.manualUpi === "boolean" ? { value: stored.manualUpi, source: "console" } : { value: false, source: "default" };
}

/** Hermes powers are ON unless the owner switched them off (they were live before the switches existed). */
export const resolveHermesPower = (stored: StoredOwnerSettings, key: "hermesHold" | "hermesOffers"): Resolved<boolean> =>
  typeof stored[key] === "boolean" ? { value: stored[key] as boolean, source: "console" } : { value: true, source: "default" };

/** Auto-convert is OFF unless the owner switched it on (starts unticked). */
export const resolveHermesAutoConvert = (stored: StoredOwnerSettings): Resolved<boolean> =>
  typeof stored.hermesAutoConvert === "boolean" ? { value: stored.hermesAutoConvert, source: "console" } : { value: false, source: "default" };

/** Creator collab negotiation proposals are OFF unless the owner switched them on (starts unticked). */
export const resolveHermesCollab = (stored: StoredOwnerSettings): Resolved<boolean> =>
  typeof stored.hermesCollab === "boolean" ? { value: stored.hermesCollab, source: "console" } : { value: false, source: "default" };

/** Hermes making the creator hosting offer itself is OFF unless the owner switched it on (starts unticked). */
export const resolveHermesCollabOffer = (stored: StoredOwnerSettings): Resolved<boolean> =>
  typeof stored.hermesCollabOffer === "boolean" ? { value: stored.hermesCollabOffer, source: "console" } : { value: false, source: "default" };

/** Takeover hold and automatic hand-back (wa-takeover-rules.ts) are OFF unless the owner switched them on (starts unticked). */
export const resolveWaTakeoverHold = (stored: StoredOwnerSettings): Resolved<boolean> =>
  typeof stored.waTakeoverHold === "boolean" ? { value: stored.waTakeoverHold, source: "console" } : { value: false, source: "default" };

export type CollabCeilings = {
  maxPercent: number;
  maxFreeNights: number;
  minNightlyInr: number;
  minNights: number;
  maxGuests: number;
  weekdaysOnly: boolean;
  allowPeak: boolean;
  expiresDays: number;
};

export const DEFAULT_COLLAB_CEILINGS: CollabCeilings = {
  maxPercent: 50,
  maxFreeNights: 2,
  minNightlyInr: 2500,
  minNights: 2,
  maxGuests: 4,
  weekdaysOnly: true,
  allowPeak: false,
  expiresDays: 30,
};

function sanitizeCollabCeilings(raw: unknown): CollabCeilings | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const base = { ...DEFAULT_COLLAB_CEILINGS };
  const intIn = (k: keyof CollabCeilings, min: number, max: number): number | undefined => {
    if (!(k in r)) return base[k] as number;
    const n = r[k];
    return typeof n === "number" && Number.isInteger(n) && n >= min && n <= max ? n : undefined;
  };
  const maxPercent = intIn("maxPercent", 0, 100);
  const maxFreeNights = intIn("maxFreeNights", 0, 7);
  const minNightlyInr = intIn("minNightlyInr", 0, 25000);
  const minNights = intIn("minNights", 1, 14);
  const maxGuests = intIn("maxGuests", 1, 5);
  const expiresDays = intIn("expiresDays", 1, 180);
  if (
    maxPercent === undefined ||
    maxFreeNights === undefined ||
    minNightlyInr === undefined ||
    minNights === undefined ||
    maxGuests === undefined ||
    expiresDays === undefined
  ) {
    return undefined;
  }
  const weekdaysOnly = "weekdaysOnly" in r ? (typeof r.weekdaysOnly === "boolean" ? r.weekdaysOnly : undefined) : base.weekdaysOnly;
  const allowPeak = "allowPeak" in r ? (typeof r.allowPeak === "boolean" ? r.allowPeak : undefined) : base.allowPeak;
  if (weekdaysOnly === undefined || allowPeak === undefined) return undefined;
  return { maxPercent, maxFreeNights, minNightlyInr, minNights, maxGuests, weekdaysOnly, allowPeak, expiresDays };
}

export function resolveCollabCeilings(stored: StoredOwnerSettings): Resolved<CollabCeilings> {
  if (!stored.collabCeilings) return { value: { ...DEFAULT_COLLAB_CEILINGS }, source: "default" };
  return {
    value: { ...DEFAULT_COLLAB_CEILINGS, ...stored.collabCeilings },
    source: "console",
  };
}

/** Nemotron routing is OFF unless the owner switched it on in the console. */
export const resolveHermesNemotron = (stored: StoredOwnerSettings): Resolved<boolean> =>
  typeof stored.hermesNemotron === "boolean" ? { value: stored.hermesNemotron, source: "console" } : { value: false, source: "default" };

export const resolveHermesInstagram = (stored: StoredOwnerSettings): Resolved<boolean> =>
  typeof stored.hermesInstagram === "boolean" ? { value: stored.hermesInstagram, source: "console" } : { value: false, source: "default" };

/** Failover from Nemotron to Claude API on Instagram is OFF by default (Nemotron-only strictly). */
export const resolveHermesInstagramClaudeFailover = (stored: StoredOwnerSettings): Resolved<boolean> =>
  typeof stored.hermesInstagramClaudeFailover === "boolean"
    ? { value: stored.hermesInstagramClaudeFailover, source: "console" }
    : { value: false, source: "default" };

/** Instagram on the WhatsApp engine is OFF until the owner switches it on to compare. */
export const resolveHermesInstagramShared = (stored: StoredOwnerSettings): Resolved<boolean> =>
  typeof stored.hermesInstagramShared === "boolean" ? { value: stored.hermesInstagramShared, source: "console" } : { value: false, source: "default" };

/** Guest case files for Hermes are OFF until the owner switches them on. */
export const resolveHermesCaseFile = (stored: StoredOwnerSettings): Resolved<boolean> =>
  typeof stored.hermesCaseFile === "boolean" ? { value: stored.hermesCaseFile, source: "console" } : { value: false, source: "default" };

/** Per-request guest threads are OFF until the owner switches them on (they ride on the case file). */
export const resolveHermesGuestThreads = (stored: StoredOwnerSettings): Resolved<boolean> =>
  typeof stored.hermesGuestThreads === "boolean" ? { value: stored.hermesGuestThreads, source: "console" } : { value: false, source: "default" };
/** Gemini answers first wherever Claude would (Claude as backup, 30-minute skip after a failure). Off by default. */
export const resolveHermesGeminiFirst = (stored: StoredOwnerSettings): Resolved<boolean> =>
  typeof stored.hermesGeminiFirst === "boolean" ? { value: stored.hermesGeminiFirst, source: "console" } : { value: false, source: "default" };

/** Instagram new-message alert is OFF unless the owner switched it on in the console. */
export const resolveInstagram = (stored: StoredOwnerSettings): Resolved<boolean> =>
  typeof stored.instagram === "boolean" ? { value: stored.instagram, source: "console" } : { value: false, source: "default" };

/** Business continuity: with online payment down, the manual UPI option always shows, whatever the toggle. */
export const showManualUpi = (manualOn: boolean, onlineOn: boolean): boolean => manualOn || !onlineOn;

/** After a failed online checkout the gateway counts as down this long, so the QR shows meanwhile. */
const ONLINE_FALLBACK_MS = 30 * 60_000;
export const onlineRecentlyFailed = (failedAt: number | null, now: number): boolean => failedAt !== null && now - failedAt < ONLINE_FALLBACK_MS;

/** What the WhatsApp Business API needs before the owner may switch to it. */
export type WhatsappReadiness = { ready: boolean; missing: string[]; warnings: string[] };

export function whatsappReadiness(env: Env): WhatsappReadiness {
  const missing: string[] = [];
  if (!fromEnv(env, "WHATSAPP_PHONE_NUMBER_ID")) missing.push("WHATSAPP_PHONE_NUMBER_ID is not set on Railway");
  if (!fromEnv(env, "WHATSAPP_ACCESS_TOKEN")) missing.push("WHATSAPP_ACCESS_TOKEN is not set on Railway");
  if (env["WHATSAPP_ENABLED"] !== "true") missing.push("WHATSAPP_ENABLED is not \"true\" on Railway");
  const warnings: string[] = [];
  if (!fromEnv(env, "WHATSAPP_CONFIRMATION_TEMPLATE")) {
    warnings.push("No approved confirmation template (WHATSAPP_CONFIRMATION_TEMPLATE): confirmation PDFs still go by email or your own WhatsApp");
  }
  return { ready: missing.length === 0, missing, warnings };
}

/**
 * Manual (the owner's own WhatsApp) or the Business API. An unset choice
 * keeps whatever the server did before this switch existed: the API when it
 * is switched on, otherwise manual. So deploying this never starts or stops a
 * message by itself.
 */
export function resolveWhatsappMode(stored: StoredOwnerSettings, env: Env): Resolved<WhatsappMode> {
  if (stored.whatsappMode === "manual" || stored.whatsappMode === "api") {
    return { value: stored.whatsappMode, source: "console" };
  }
  return { value: whatsappReadiness(env).ready ? "api" : "manual", source: "default" };
}

/**
 * Which kinds send without approval. Unset keeps the old Railway switch:
 * WHATSAPP_REQUIRE_APPROVAL=false meant all of them, anything else none.
 */
export function resolveAutoSend(stored: StoredOwnerSettings, env: Env): Resolved<AutoSendKind[]> {
  if (Array.isArray(stored.whatsappAutoSend)) {
    const known = stored.whatsappAutoSendKnown ?? LEGACY_KNOWN_KINDS;
    const added = AUTO_SEND_KINDS.filter((k) => !known.includes(k) && !stored.whatsappAutoSend!.includes(k));
    return { value: [...stored.whatsappAutoSend, ...added], source: "console" };
  }
  return env["WHATSAPP_REQUIRE_APPROVAL"] === "false"
    ? { value: [...RAILWAY_AUTO_SEND_KINDS], source: "railway" }
    : { value: [], source: "default" };
}

function autoSendFrom(v: unknown): AutoSendKind[] | undefined {
  if (!Array.isArray(v) || !v.every((k) => (AUTO_SEND_KINDS as readonly unknown[]).includes(k))) return undefined;
  return AUTO_SEND_KINDS.filter((k) => v.includes(k));
}

export function eventEnabled(map: Partial<Record<OwnerEvent, boolean>> | undefined, event: OwnerEvent, channel: "push" | "email" = "push"): boolean {
  const saved = map?.[event];
  return typeof saved === "boolean" ? saved : OWNER_EVENT_INFO[event][channel];
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Inside quiet hours right now (IST)? A window may run past midnight, e.g. 22:00 to 07:00. */
export function inQuietHours(quiet: StoredOwnerSettings["quietHours"], now: Date): boolean {
  if (!quiet || !HHMM.test(quiet.start) || !HHMM.test(quiet.end) || quiet.start === quiet.end) return false;
  const ist = new Date(now.getTime() + 330 * 60_000);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const toMin = (v: string) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3));
  const start = toMin(quiet.start);
  const end = toMin(quiet.end);
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

function quietFrom(value: unknown): { start: string; end: string } | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object") return undefined;
  const { start, end } = value as Record<string, unknown>;
  return typeof start === "string" && typeof end === "string" && HHMM.test(start) && HHMM.test(end) && start !== end ? { start, end } : undefined;
}

/* ------------------------------------------------------------------ *
 * Reading the stored document, and validating a change
 * ------------------------------------------------------------------ */

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;

/** "+91 98300 12345", "9830012345", "919830012345" → "+91 98300 12345". Indian mobiles only. */
export function normaliseIndianMobile(raw: string): string | null {
  let digits = raw.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (!/^[6-9]\d{9}$/.test(digits)) return null;
  return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
}

function eventMap(value: unknown): Partial<Record<OwnerEvent, boolean>> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const out: Partial<Record<OwnerEvent, boolean>> = {};
  for (const event of OWNER_EVENTS) {
    const v = (value as Record<string, unknown>)[event];
    if (typeof v === "boolean") out[event] = v;
  }
  return out;
}

/** Whatever is in the database, made safe. Bad or old values are dropped, never thrown. */
export function parseStoredSettings(raw: string | null | undefined): StoredOwnerSettings {
  if (!raw) return {};
  let data: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    data = parsed as Record<string, unknown>;
  } catch {
    return {};
  }
  const out: StoredOwnerSettings = {};
  if (typeof data.alertEmail === "string" && EMAIL.test(data.alertEmail)) out.alertEmail = data.alertEmail;
  if (typeof data.ownerWhatsapp === "string") out.ownerWhatsapp = normaliseIndianMobile(data.ownerWhatsapp);
  if (typeof data.caretakerWhatsapp === "string") out.caretakerWhatsapp = normaliseIndianMobile(data.caretakerWhatsapp);
  if (cleanPersonName(data.caretakerName)) out.caretakerName = cleanPersonName(data.caretakerName);
  if (cleanPersonName(data.ownerSignature)) out.ownerSignature = cleanPersonName(data.ownerSignature);
  const quiet = quietFrom(data.quietHours);
  if (quiet) out.quietHours = quiet;
  if (typeof data.whatsappAutoreply === "boolean") out.whatsappAutoreply = data.whatsappAutoreply;
  if (typeof data.manualUpi === "boolean") out.manualUpi = data.manualUpi;
  if (typeof data.hermesHold === "boolean") out.hermesHold = data.hermesHold;
  if (typeof data.hermesOffers === "boolean") out.hermesOffers = data.hermesOffers;
  if (typeof data.hermesAutoConvert === "boolean") out.hermesAutoConvert = data.hermesAutoConvert;
  if (typeof data.hermesCollab === "boolean") out.hermesCollab = data.hermesCollab;
  if (typeof data.hermesCollabOffer === "boolean") out.hermesCollabOffer = data.hermesCollabOffer;
  if (typeof data.waTakeoverHold === "boolean") out.waTakeoverHold = data.waTakeoverHold;
  const ceilings = sanitizeCollabCeilings(data.collabCeilings);
  if (ceilings) out.collabCeilings = ceilings;
  if (typeof data.hermesNemotron === "boolean") out.hermesNemotron = data.hermesNemotron;
  if (typeof data.instagram === "boolean") out.instagram = data.instagram;
  if (typeof data.hermesInstagram === "boolean") out.hermesInstagram = data.hermesInstagram;
  if (typeof data.hermesInstagramClaudeFailover === "boolean") out.hermesInstagramClaudeFailover = data.hermesInstagramClaudeFailover;
  if (typeof data.hermesInstagramShared === "boolean") out.hermesInstagramShared = data.hermesInstagramShared;
  if (typeof data.hermesCaseFile === "boolean") out.hermesCaseFile = data.hermesCaseFile;
  if (typeof data.hermesGuestThreads === "boolean") out.hermesGuestThreads = data.hermesGuestThreads;
  if (typeof data.hermesGeminiFirst === "boolean") out.hermesGeminiFirst = data.hermesGeminiFirst;
  if (data.whatsappMode === "manual" || data.whatsappMode === "api") out.whatsappMode = data.whatsappMode;
  const autoSend = autoSendFrom(data.whatsappAutoSend);
  if (autoSend) out.whatsappAutoSend = autoSend;
  const known = autoSendFrom(data.whatsappAutoSendKnown);
  if (known) out.whatsappAutoSendKnown = known;
  const push = eventMap(data.pushEvents);
  if (push) out.pushEvents = push;
  const email = eventMap(data.emailEvents);
  if (email) out.emailEvents = email;
  return out;
}

/** Fields whose change needs a fresh confirmation (fingerprint in the app, password on the web). */
export const SENSITIVE_FIELDS = ["alertEmail", "ownerWhatsapp", "caretakerWhatsapp", "whatsappMode", "whatsappAutoSend", "manualUpi", "hermesHold", "hermesOffers", "hermesAutoConvert", "hermesCollab", "hermesCollabOffer", "waTakeoverHold", "collabCeilings", "hermesNemotron", "instagram", "hermesInstagram", "hermesInstagramClaudeFailover", "hermesInstagramShared", "hermesCaseFile", "hermesGuestThreads", "hermesGeminiFirst"] as const;

export type SettingsPatchResult =
  | { ok: true; next: StoredOwnerSettings; changed: string[]; sensitive: boolean }
  | { ok: false; status: 400 | 409; error: string };

/**
 * Applies a PATCH from the console. `null` or "" clears a field back to its
 * Railway/default value. Unknown fields are refused rather than ignored, so a
 * typo in a client can never look like a save.
 */
export function applySettingsPatch(current: StoredOwnerSettings, body: unknown, env: Env): SettingsPatchResult {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, status: 400, error: "Send the settings to change as a JSON object." };
  }
  const input = { ...(body as Record<string, unknown>) };
  delete input.confirmPassword;
  const allowed = new Set(["alertEmail", "ownerWhatsapp", "caretakerWhatsapp", "caretakerName", "ownerSignature", "quietHours", "whatsappAutoreply", "manualUpi", "hermesHold", "hermesOffers", "hermesAutoConvert", "hermesCollab", "hermesCollabOffer", "waTakeoverHold", "collabCeilings", "hermesNemotron", "instagram", "hermesInstagram", "hermesInstagramClaudeFailover", "hermesInstagramShared", "hermesCaseFile", "hermesGuestThreads", "hermesGeminiFirst", "whatsappMode", "whatsappAutoSend", "pushEvents", "emailEvents"]);
  const unknown = Object.keys(input).filter((k) => !allowed.has(k));
  if (unknown.length) return { ok: false, status: 400, error: `Unknown setting: ${unknown.join(", ")}.` };

  const next: StoredOwnerSettings = { ...current };
  const changed: string[] = [];
  const blank = (v: unknown) => v === null || (typeof v === "string" && v.trim() === "");

  if ("alertEmail" in input) {
    const v = input.alertEmail;
    if (blank(v)) next.alertEmail = null;
    else if (typeof v === "string" && EMAIL.test(v.trim()) && v.trim().length <= 254) next.alertEmail = v.trim().toLowerCase();
    else return { ok: false, status: 400, error: "That alert email address does not look right." };
  }
  for (const field of ["ownerWhatsapp", "caretakerWhatsapp"] as const) {
    if (!(field in input)) continue;
    const v = input[field];
    if (blank(v)) next[field] = null;
    else if (typeof v === "string" && normaliseIndianMobile(v)) next[field] = normaliseIndianMobile(v);
    else return { ok: false, status: 400, error: `${field === "ownerWhatsapp" ? "Your" : "The caretaker's"} WhatsApp number must be a 10-digit Indian mobile.` };
  }
  for (const field of ["caretakerName", "ownerSignature"] as const) {
    if (!(field in input)) continue;
    const v = input[field];
    if (blank(v)) next[field] = null;
    else if (cleanPersonName(v)) next[field] = cleanPersonName(v);
    else return { ok: false, status: 400, error: `${field === "caretakerName" ? "The caretaker's name" : "Your signature"} should be 2 to 60 letters.` };
  }
  if ("quietHours" in input) {
    const q = quietFrom(input.quietHours);
    if (q === undefined) return { ok: false, status: 400, error: "Quiet hours need a start and an end time, like 22:00 and 07:00." };
    next.quietHours = q;
  }
  if ("whatsappAutoreply" in input) {
    const v = input.whatsappAutoreply;
    if (v === null) next.whatsappAutoreply = null;
    else if (typeof v === "boolean") next.whatsappAutoreply = v;
    else return { ok: false, status: 400, error: "Auto-reply must be on or off." };
  }
  if ("manualUpi" in input) {
    const v = input.manualUpi;
    if (v === null) next.manualUpi = null;
    else if (typeof v === "boolean") next.manualUpi = v;
    else return { ok: false, status: 400, error: "Manual UPI must be on or off." };
  }
  if ("instagram" in input) {
    const v = input.instagram;
    if (v === null) next.instagram = null;
    else if (typeof v === "boolean") next.instagram = v;
    else return { ok: false, status: 400, error: "The Instagram alert must be on or off." };
  }
  if ("hermesInstagram" in input) {
    const v = input.hermesInstagram;
    if (v === null) next.hermesInstagram = null;
    else if (typeof v === "boolean") next.hermesInstagram = v;
    else return { ok: false, status: 400, error: "Hermes on Instagram must be on or off." };
  }
  if ("hermesInstagramClaudeFailover" in input) {
    const v = input.hermesInstagramClaudeFailover;
    if (v === null) next.hermesInstagramClaudeFailover = null;
    else if (typeof v === "boolean") next.hermesInstagramClaudeFailover = v;
    else return { ok: false, status: 400, error: "Instagram Claude failover must be on or off." };
  }
  if ("hermesInstagramShared" in input) {
    const v = input.hermesInstagramShared;
    if (v === null) next.hermesInstagramShared = null;
    else if (typeof v === "boolean") next.hermesInstagramShared = v;
    else return { ok: false, status: 400, error: "Instagram on the WhatsApp engine must be on or off." };
  }
  if ("hermesCaseFile" in input) {
    const v = input.hermesCaseFile;
    if (v === null) next.hermesCaseFile = null;
    else if (typeof v === "boolean") next.hermesCaseFile = v;
    else return { ok: false, status: 400, error: "Guest case files must be on or off." };
  }
  if ("hermesGeminiFirst" in input) {
    const v = input.hermesGeminiFirst;
    if (v === null) next.hermesGeminiFirst = null;
    else if (typeof v === "boolean") next.hermesGeminiFirst = v;
    else return { ok: false, status: 400, error: "Gemini first must be on or off." };
  }
  if ("hermesGuestThreads" in input) {
    const v = input.hermesGuestThreads;
    if (v === null) next.hermesGuestThreads = null;
    else if (typeof v === "boolean") next.hermesGuestThreads = v;
    else return { ok: false, status: 400, error: "Guest request threads must be on or off." };
  }
  for (const key of ["hermesHold", "hermesOffers", "hermesAutoConvert", "hermesCollab", "hermesCollabOffer", "waTakeoverHold", "hermesNemotron"] as const) {
    if (!(key in input)) continue;
    const v = input[key];
    if (v === null) next[key] = null;
    else if (typeof v === "boolean") next[key] = v;
    else return { ok: false, status: 400, error: "Hermes switches must be on or off." };
  }
  if ("collabCeilings" in input) {
    const merged = input.collabCeilings === null
      ? null
      : typeof input.collabCeilings === "object" && input.collabCeilings && !Array.isArray(input.collabCeilings)
        ? sanitizeCollabCeilings({ ...resolveCollabCeilings(next).value, ...(input.collabCeilings as Record<string, unknown>) })
        : undefined;
    if (merged === undefined) {
      return { ok: false, status: 400, error: "Collab ceilings contain an out-of-range or invalid value." };
    }
    next.collabCeilings = merged;
  }
  if ("whatsappMode" in input) {
    const v = input.whatsappMode;
    if (v !== "manual" && v !== "api") return { ok: false, status: 400, error: "WhatsApp mode must be manual or api." };
    if (v === "api") {
      const readiness = whatsappReadiness(env);
      if (!readiness.ready) {
        return { ok: false, status: 409, error: `The WhatsApp Business API is not ready yet: ${readiness.missing.join("; ")}.` };
      }
    }
    next.whatsappMode = v;
  }
  if ("whatsappAutoSend" in input) {
    const v = input.whatsappAutoSend;
    if (v === null) next.whatsappAutoSend = null;
    else {
      const kinds = autoSendFrom(v);
      if (!kinds) return { ok: false, status: 400, error: `Auto-send takes a list of: ${AUTO_SEND_KINDS.join(", ")}.` };
      next.whatsappAutoSend = kinds;
      next.whatsappAutoSendKnown = [...AUTO_SEND_KINDS]; // what the owner saw: anything newer starts ticked
    }
  }
  for (const field of ["pushEvents", "emailEvents"] as const) {
    if (!(field in input)) continue;
    const v = input[field];
    if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, status: 400, error: `${field} must be an object of on/off switches.` };
    const bad = Object.entries(v as Record<string, unknown>).find(([k, b]) => !(OWNER_EVENTS as readonly string[]).includes(k) || typeof b !== "boolean");
    if (bad) return { ok: false, status: 400, error: `Unknown or invalid alert switch: ${bad[0]}.` };
    next[field] = { ...(current[field] ?? {}), ...(v as Partial<Record<OwnerEvent, boolean>>) };
  }

  for (const key of Object.keys(input)) {
    const before = JSON.stringify((current as Record<string, unknown>)[key] ?? null);
    const after = JSON.stringify((next as Record<string, unknown>)[key] ?? null);
    if (before !== after) changed.push(key);
  }
  const sensitive = changed.some((k) => (SENSITIVE_FIELDS as readonly string[]).includes(k));
  return { ok: true, next, changed, sensitive };
}

/* ------------------------------------------------------------------ *
 * What the console shows
 * ------------------------------------------------------------------ */

/** Railway variables listed in Settings > System: whether set, never the value (UPI aside). */
export const RAILWAY_STATUS_VARS = [
  { name: "RAJ_KUTHIR_ADMIN_PASSWORD_HASH", group: "Security" },
  { name: "RAJ_KUTHIR_SESSION_SECRET", group: "Security" },
  { name: "RAJ_KUTHIR_UPI_ID", group: "Payments", showValue: true },
  { name: "RAJ_KUTHIR_UPI_NAME", group: "Payments", showValue: true },
  { name: "WHATSAPP_ENABLED", group: "WhatsApp", showValue: true },
  { name: "WHATSAPP_REQUIRE_APPROVAL", group: "WhatsApp", showValue: true },
  { name: "WHATSAPP_PHONE_NUMBER_ID", group: "WhatsApp" },
  { name: "WHATSAPP_ACCESS_TOKEN", group: "WhatsApp" },
  { name: "WHATSAPP_APP_SECRET", group: "WhatsApp" },
  { name: "WHATSAPP_VERIFY_TOKEN", group: "WhatsApp" },
  { name: "WHATSAPP_CONFIRMATION_TEMPLATE", group: "WhatsApp", showValue: true },
  { name: "WHATSAPP_INVOICE_TEMPLATE", group: "WhatsApp", showValue: true },
  { name: "WHATSAPP_REVIEW_TEMPLATES", group: "WhatsApp", showValue: true },
  { name: "WHATSAPP_CHECKOUT_TEMPLATE", group: "WhatsApp", showValue: true },
  { name: "WHATSAPP_VERIFICATION_TEMPLATE", group: "WhatsApp", showValue: true },
  { name: "WHATSAPP_BUTTON_TEMPLATES", group: "WhatsApp", showValue: true },
  { name: "WHATSAPP_CAMPAIGNS", group: "WhatsApp", showValue: true },
  { name: "WHATSAPP_TEST_NUMBERS", group: "WhatsApp agent", showValue: true },
  { name: "HERMES_WEBHOOK_URL", group: "WhatsApp agent", showValue: true },
  { name: "HERMES_MCP_TOKEN", group: "WhatsApp agent" },
  { name: "HERMES_API_URL", group: "WhatsApp agent", showValue: true },
  { name: "HERMES_API_KEY", group: "WhatsApp agent" },
  { name: "MAIL_ENCRYPTION_KEY", group: "Mail" },
  { name: "WHATSAPP_CARETAKER_TEMPLATE", group: "Caretaker alerts", showValue: true },
  { name: "WHATSAPP_MANAGEMENT_TEMPLATE", group: "Caretaker alerts", showValue: true },
  { name: "MANAGEMENT_WHATSAPP", group: "Caretaker alerts", showValue: true },
  { name: "ANTHROPIC_API_KEY", group: "Review drafts" },
  { name: "RAJ_KUTHIR_CALENDAR_FEED_TOKEN", group: "Calendars" },
  { name: "GA4_MEASUREMENT_ID", group: "Analytics", showValue: true },
] as const;

export function railwayStatus(env: Env) {
  return RAILWAY_STATUS_VARS.map((v) => {
    const raw = env[v.name]?.trim();
    return {
      name: v.name,
      group: v.group,
      set: Boolean(raw),
      value: "showValue" in v && v.showValue && raw ? raw : null,
    };
  });
}

/** The whole Settings view: effective values, where each came from, and readiness. */
/** Whether the hermes service reported an NVIDIA key (see hermesNvidiaKey in owner-settings-state). */
export type NvidiaKeyStatus = "set" | "missing" | "unknown";

export function settingsView(stored: StoredOwnerSettings, env: Env, nvidiaKey: NvidiaKeyStatus = "unknown") {
  const events = (map: StoredOwnerSettings["pushEvents"], channel: "push" | "email") =>
    Object.fromEntries(OWNER_EVENTS.map((e) => [e, eventEnabled(map, e, channel)])) as Record<OwnerEvent, boolean>;
  return {
    contacts: {
      alertEmail: resolveAlertEmail(stored, env),
      ownerWhatsapp: resolveOwnerWhatsapp(stored, env),
      caretakerWhatsapp: resolveCaretakerWhatsapp(stored, env),
      caretakerName: resolveCaretakerName(stored),
      ownerSignature: resolveOwnerSignature(stored),
    },
    whatsapp: {
      mode: resolveWhatsappMode(stored, env),
      autoreply: resolveAutoreply(stored, env),
      readiness: whatsappReadiness(env),
      requireApproval: resolveAutoSend(stored, env).value.length === 0,
      autoSend: resolveAutoSend(stored, env),
      autoSendOptions: AUTO_SEND_KINDS.map((kind) => ({ kind, ...AUTO_SEND_INFO[kind] })),
    },
    payments: { manualUpi: resolveManualUpi(stored) },
    hermes: {
      hold: resolveHermesPower(stored, "hermesHold"),
      offers: resolveHermesPower(stored, "hermesOffers"),
      autoConvert: resolveHermesAutoConvert(stored),
      collab: resolveHermesCollab(stored),
      collabOffer: resolveHermesCollabOffer(stored),
      takeover: resolveWaTakeoverHold(stored),
      collabCeilings: resolveCollabCeilings(stored),
      nemotron: resolveHermesNemotron(stored),
      nvidiaKey,
    },
    instagram: resolveInstagram(stored),
    hermesInstagram: resolveHermesInstagram(stored),
    hermesInstagramClaudeFailover: resolveHermesInstagramClaudeFailover(stored),
    hermesInstagramShared: resolveHermesInstagramShared(stored),
    hermesCaseFile: resolveHermesCaseFile(stored),
    hermesGuestThreads: resolveHermesGuestThreads(stored),
    hermesGeminiFirst: resolveHermesGeminiFirst(stored),
    alerts: {
      push: events(stored.pushEvents, "push"),
      email: events(stored.emailEvents, "email"),
      quietHours: stored.quietHours ?? null,
      events: OWNER_EVENTS.map((event) => ({ event, label: OWNER_EVENT_INFO[event].label, description: OWNER_EVENT_INFO[event].description })),
    },
    railway: railwayStatus(env),
    sensitiveFields: SENSITIVE_FIELDS,
  };
}
