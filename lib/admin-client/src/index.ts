/**
 * The owner console's API client, shared by the web console and the phone app.
 *
 * Transport only differs in two ways, both set once at start-up:
 *  - the web console calls relative /api paths with its HttpOnly cookie
 *    (the default: nothing to configure);
 *  - the phone app calls https://rajkuthirhomestays.casa with
 *    `Authorization: Bearer <token>`, the token read from secure storage.
 *
 * Plain async functions, no React: each client wraps them in its own hooks.
 */

export class AdminApiError extends Error {
  readonly status: number;
  /** True when the server wants the password (web) or fingerprint (app) again. */
  readonly needsConfirmation: boolean;

  constructor(message: string, status: number, needsConfirmation = false) {
    super(message);
    this.name = 'AdminApiError';
    this.status = status;
    this.needsConfirmation = needsConfirmation;
  }
}

type TokenGetter = () => Promise<string | null> | string | null;

let baseUrl = '';
let getToken: TokenGetter | null = null;
let onUnauthorized: (() => void) | null = null;

/** Phone app: `configureAdminClient({ baseUrl: 'https://…', getToken })`. The web console never calls this. */
export function configureAdminClient(options: { baseUrl?: string; getToken?: TokenGetter | null; onUnauthorized?: (() => void) | null }): void {
  if (options.baseUrl !== undefined) baseUrl = options.baseUrl.replace(/\/+$/, '');
  if (options.getToken !== undefined) getToken = options.getToken;
  if (options.onUnauthorized !== undefined) onUnauthorized = options.onUnauthorized;
}

export async function adminFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has('Content-Type') && !(init?.body instanceof FormData)) headers.set('Content-Type', 'application/json');
  const token = getToken ? await getToken() : null;
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const response = await fetch(`${baseUrl}${path}`, {
    credentials: token ? 'omit' : 'include',
    ...init,
    headers,
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: unknown; needsConfirmation?: unknown };
    if (response.status === 401) onUnauthorized?.();
    throw new AdminApiError(
      typeof body.error === 'string' ? body.error : `Request failed (${response.status})`,
      response.status,
      body.needsConfirmation === true,
    );
  }

  return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
}

const json = (method: string, body?: unknown): RequestInit => ({ method, body: body === undefined ? undefined : JSON.stringify(body) });

/* ------------------------------------------------------------- session */

export type AdminSession = { signedIn: boolean; configured: boolean; via: 'web' | 'app' | null };
export const getSession = () => adminFetch<AdminSession>('/api/admin/me');

/* -------------------------------------------------------- phone sign-in */

export type OwnerDevice = {
  id: string;
  name: string;
  platform: string;
  createdAt: string;
  lastSeenAt: string;
  signedOut: boolean;
  pushEnabled: boolean;
  thisDevice: boolean;
};

export const appLogin = (input: { password: string; deviceName: string; platform: 'android' | 'ios' }) =>
  adminFetch<{ token: string; device: OwnerDevice }>('/api/admin/app/login', json('POST', input));
export const appLogout = () => adminFetch<void>('/api/admin/app/logout', json('POST'));
export const setPushToken = (pushToken: string | null) => adminFetch<void>('/api/admin/app/push-token', json('PUT', { pushToken }));
export const listDevices = () => adminFetch<{ devices: OwnerDevice[] }>('/api/admin/devices');
export const revokeDevice = (id: string, confirmPassword?: string) =>
  adminFetch<void>(`/api/admin/devices/${encodeURIComponent(id)}`, json('DELETE', confirmPassword ? { confirmPassword } : {}));

/* ------------------------------------------------------------- settings */

export const OWNER_EVENTS = [
  'booking_hold',
  'booking_confirmed',
  'payment_submitted',
  'enquiry',
  'ota_booking',
  'ota_cancellation',
  'checkin_tomorrow',
  'message_draft',
  'message_failed',
  'documents_uploaded',
  'invoice_check_failed',
  'review_received',
  'guest_feedback',
  'ops_incident',
  'guest_wants_host',
  'instagram_dm',
  'guest_phone_needed',
] as const;
export type OwnerEvent = (typeof OWNER_EVENTS)[number];
export type SettingSource = 'console' | 'railway' | 'default';
export type Resolved<T> = { value: T; source: SettingSource };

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

export type ConversationCategory = 'converted' | 'collab' | 'lead' | 'other';

export type CollabOfferStatus = 'pending' | 'approved' | 'rejected' | 'sent' | 'send_failed';
export type WhatsappMode = 'manual' | 'api';
export type AutoSendKind = 'booking_confirmed' | 'checkin_reminder' | 'checkin_welcome' | 'checkout_today' | 'dates_available' | 'enquiry_quote' | 'review_request' | 'verification_reminder' | 'booking_received' | 'checkin_deposit' | 'deposit_refunded' | 'owner_new_booking' | 'balance_due';

export type SettingsView = {
  contacts: {
    alertEmail: Resolved<string | null>;
    ownerWhatsapp: Resolved<string>;
    caretakerWhatsapp: Resolved<string>;
    caretakerName: Resolved<string | null>;
    ownerSignature: Resolved<string>;
  };
  whatsapp: {
    mode: Resolved<WhatsappMode>;
    autoreply: Resolved<boolean>;
    readiness: { ready: boolean; missing: string[]; warnings: string[] };
    requireApproval: boolean;
    /** Booking messages that go out without approval; everything else waits. */
    autoSend: Resolved<AutoSendKind[]>;
    autoSendOptions: { kind: AutoSendKind; label: string; description: string }[];
  };
  /** Manual UPI (QR + transaction ID) on the pay page; when off it still shows while online payment is down. */
  payments: { manualUpi: Resolved<boolean> };
  /** What Hermes may do alone on WhatsApp and creator collabs. */
  hermes: {
    hold: Resolved<boolean>;
    offers: Resolved<boolean>;
    autoConvert: Resolved<boolean>;
    collab: Resolved<boolean>;
    collabOffer: Resolved<boolean>;
    takeover: Resolved<boolean>;
    collabCeilings: Resolved<CollabCeilings>;
    nemotron: Resolved<boolean>;
    nvidiaKey: 'set' | 'missing' | 'unknown';
  };
  /** Owner alert for a new Instagram message; Default off. */
  instagram: Resolved<boolean>;
  /** Hermes answers Instagram DMs itself (needs `instagram` on too). Default off. */
  hermesInstagram: Resolved<boolean>;
  /** Fail over Instagram DMs from Nemotron to Claude API on error/escalate. Default off (Nemotron-only). */
  hermesInstagramClaudeFailover: Resolved<boolean>;
  hermesInstagramShared: Resolved<boolean>;
  hermesCaseFile: Resolved<boolean>;
  hermesGuestThreads: Resolved<boolean>;
  hermesGeminiFirst: Resolved<boolean>;
  alerts: {
    push: Record<OwnerEvent, boolean>;
    email: Record<OwnerEvent, boolean>;
    /** IST "HH:MM"; alerts arrive without sound inside it. Null: always with sound. */
    quietHours: { start: string; end: string } | null;
    /** Labels and descriptions for the Settings list, in display order. */
    events: { event: OwnerEvent; label: string; description: string }[];
  };
  railway: { name: string; group: string; set: boolean; value: string | null }[];
  sensitiveFields: readonly string[];
};

export type SettingsPatch = Partial<{
  alertEmail: string | null;
  ownerWhatsapp: string | null;
  caretakerWhatsapp: string | null;
  caretakerName: string | null;
  ownerSignature: string | null;
  quietHours: { start: string; end: string } | null;
  whatsappAutoreply: boolean | null;
  manualUpi: boolean | null;
  hermesHold: boolean | null;
  hermesOffers: boolean | null;
  hermesAutoConvert: boolean | null;
  hermesCollab: boolean | null;
  hermesCollabOffer: boolean | null;
  waTakeoverHold: boolean | null;
  collabCeilings: Partial<CollabCeilings> | null;
  hermesNemotron: boolean | null;
  instagram: boolean | null;
  hermesInstagram: boolean | null;
  hermesInstagramClaudeFailover: boolean | null;
  hermesInstagramShared: boolean | null;
  hermesCaseFile: boolean | null;
  hermesGuestThreads: boolean | null;
  hermesGeminiFirst: boolean | null;
  whatsappMode: WhatsappMode;
  whatsappAutoSend: AutoSendKind[] | null;
  pushEvents: Partial<Record<OwnerEvent, boolean>>;
  emailEvents: Partial<Record<OwnerEvent, boolean>>;
}> & { confirmPassword?: string };

export const getSettings = () => adminFetch<SettingsView>('/api/admin/settings');
export const patchSettings = (patch: SettingsPatch) =>
  adminFetch<{ changed: string[]; settings: SettingsView }>('/api/admin/settings', json('PATCH', patch));

export type AuditEntry = { at: string; via: 'web' | 'app'; action: string; detail: Record<string, unknown> };
export const getAudit = () => adminFetch<{ entries: AuditEntry[] }>('/api/admin/audit');

/* --------------------------------------------------- WhatsApp messages */

export type OutboxMessage = {
  id: string;
  bookingId: string | null;
  enquiryId: string | null;
  kind: 'booking_confirmed' | 'checkin_reminder' | 'checkin_welcome' | 'checkout_today' | 'review_request' | 'verification_reminder' | 'booking_received' | 'checkin_deposit' | 'deposit_refunded' | 'owner_new_booking' | 'enquiry_quote' | 'balance_due';
  status: 'draft' | 'pending' | 'sent' | 'failed' | 'cancelled';
  toPhone: string;
  preview: string;
  sendAfter: string;
  error: string | null;
  providerMessageId: string | null;
  deliveryStatus: string | null;
  sentAt: string | null;
  /** The owner paused this message; it stays queued but does not go out. */
  pausedAt: string | null;
};

export const getOutbox = () =>
  adminFetch<{ configured: boolean; enabled: boolean; mode: WhatsappMode; messages: OutboxMessage[] }>('/api/notifications');
export const approveMessage = (id: string) => adminFetch<OutboxMessage>(`/api/notifications/${id}/approve`, json('POST'));
export const cancelMessage = (id: string) => adminFetch<OutboxMessage>(`/api/notifications/${id}/cancel`, json('POST'));
export const markMessageSentManually = (id: string) => adminFetch<OutboxMessage>(`/api/notifications/${id}/sent-manually`, json('POST'));

/** A wa.me link that opens the owner's own WhatsApp on the guest's chat with the text filled in. */
export function manualWhatsappLink(toPhone: string, text: string): string {
  return `https://wa.me/${toPhone.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;
}

/* ------------------------------------------------ Guest payments ledger */

export type PaymentMethod = 'upi' | 'razorpay' | 'bank' | 'cash' | 'ota';
export type LedgerRow = { id: string; amountPaise: number; method: PaymentMethod; reference: string | null; paidOn: string; source: 'owner' | 'razorpay' };
export type BookingLedger = { rows: LedgerRow[]; earlierPaise: number; receivedPaise: number };
export type UnmatchedPayment = { id: string; amountPaise: number; phone: string | null; paidOn: string; reference: string | null; note: string | null };

export const getBookingPayments = (bookingId: string) => adminFetch<BookingLedger>(`/api/admin/bookings/${bookingId}/payments`);
export const recordBookingPayment = (
  bookingId: string,
  input: { amountRupees: number; method: PaymentMethod; reference?: string; paidOn?: string },
) => adminFetch<BookingLedger>(`/api/admin/bookings/${bookingId}/payments`, json('POST', input));
export const removeBookingPayment = (bookingId: string, paymentId: string) =>
  adminFetch<BookingLedger>(`/api/admin/bookings/${bookingId}/payments/${paymentId}/remove`, json('POST'));
export type BookingCharge = { id: string; label: string; amountPaise: number };
export const getBookingCharges = (bookingId: string) => adminFetch<{ charges: BookingCharge[]; balancePaise?: number | null; kept?: { paise: number; note: string | null } | null }>(`/api/admin/bookings/${bookingId}/charges`);
export const saveBookingCharge = (bookingId: string, chargeId: string | null, input: { label: string; amountRupees: number; fromDeposit?: boolean }) =>
  adminFetch<{ charges: BookingCharge[] }>(`/api/admin/bookings/${bookingId}/charges${chargeId ? `/${chargeId}` : ''}`, json('POST', input));
export const removeBookingCharge = (bookingId: string, chargeId: string) =>
  adminFetch<{ charges: BookingCharge[] }>(`/api/admin/bookings/${bookingId}/charges/${chargeId}/remove`, json('POST'));
export const sendBalanceReminder = (bookingId: string) => adminFetch<{ sent: true }>(`/api/admin/bookings/${bookingId}/balance-reminder`, json('POST'));
export const getUnmatchedPayments = (phone?: string) =>
  adminFetch<{ payments: UnmatchedPayment[] }>('/api/admin/payments/unmatched' + (phone ? `?phone=${encodeURIComponent(phone)}` : ''));
export const attachPayment = (paymentId: string, bookingId: string) =>
  adminFetch<{ ok: true }>(`/api/admin/payments/${paymentId}/attach`, json('POST', { bookingId }));
export const ignorePayment = (paymentId: string) => adminFetch<{ ok: true }>(`/api/admin/payments/${paymentId}/ignore`, json('POST'));

/* ------------------------------------------------ Needs you */

export type NeedsYouItem = {
  key: string;
  kind: 'failed_message' | 'unmatched_payment' | 'deposit_claim' | 'chat_id' | 'ids' | 'deposit' | 'balance' | 'refund' | 'quote';
  phone: string | null;
  name: string | null;
  title: string;
  detail: string | null;
  due: string;
  claimId?: string;
  chatIdId?: string;
};
export const getNeedsYou = () => adminFetch<{ items: NeedsYouItem[] }>('/api/admin/needs-you');

/** The Front desk: every guest once, whichever way they reached us, and who is coming and going this week. */
export type DeskStage = 'enquiry' | 'quoted' | 'arriving' | 'staying' | 'past' | 'collab' | 'other';
export type DeskFilter = 'needs_you' | 'enquiries' | 'quoted' | 'arriving' | 'staying' | 'past' | 'review_pending' | 'all';
export type DeskTone = 'bad' | 'warn' | null;
export type DeskPerson = {
  key: string;
  name: string;
  phone: string | null;
  igsid: string | null;
  igHandle: string | null;
  channels: string[];
  stage: DeskStage;
  group: 'now' | 'week' | 'older';
  line: string;
  tone: DeskTone;
  at: string | null;
  waiting: boolean;
  needs: NeedsYouItem[];
  stayId: string | null;
  /** Checked out with no Google review yet: where the ask stands. */
  review: string | null;
};
export type DeskMovement = { day: string; kind: 'arriving' | 'leaving' | 'staying'; name: string; personKey: string; note: string; tone: DeskTone };
export type DeskView = { movements: DeskMovement[]; people: DeskPerson[]; loose: NeedsYouItem[]; counts: Record<DeskFilter, number> };
export const getDesk = () => adminFetch<DeskView>('/api/admin/desk');

/** One recorded change to a booking: when, who made it, and each field's old and new value. */
export type BookingEdit = { at: string; via: 'console' | 'owner app' | 'Claude' | 'Ryan' | 'site'; lines: { field: string; from: string; to: string }[] };
export const getBookingEdits = (bookingId: string) => adminFetch<{ edits: BookingEdit[] }>(`/api/bookings/${encodeURIComponent(bookingId)}/edits`);
export const confirmDepositClaim = (id: string) => adminFetch<{ ok: true }>(`/api/admin/deposit-claims/${id}/confirm`, json('POST'));
export const markChatIdDone = (id: string) => adminFetch<{ ok: true }>(`/api/admin/chat-ids/${id}/done`, json('POST'));
export const dismissDepositClaim = (id: string) => adminFetch<{ ok: true }>(`/api/admin/deposit-claims/${id}/dismiss`, json('POST'));

/* ------------------------------------------------ Instagram inbox */

export type IgConversation = {
  igsid: string;
  username: string | null;
  displayName: string | null;
  state: 'bot' | 'human';
  category?: ConversationCategory | null;
  draftReply?: string | null;
  lastMessageAt: string | null;
  replyWindowOpen: boolean;
};
export type IgMediaAttachment = {
  type: string;
  url: string | null;
  title: string | null;
  mimeType: string | null;
};

/** direction "in" = the guest, "echo" = sent from the business account. */
export type IgMessage = {
  direction: 'in' | 'echo';
  msgType: string;
  bodyText: string | null;
  media?: IgMediaAttachment[];
  createdAt: string;
};

export const getIgConversations = () => adminFetch<{ conversations: IgConversation[] }>('/api/admin/instagram/conversations');
export const syncInboxes = () =>
  adminFetch<{
    igBackfill: { syncedMessages: number; conversations: number; error: string | null };
    counts: { total: number; converted: number; collab: number; lead: number; other: number };
    scanned: number;
  }>('/api/admin/inbox/sync', json('POST', {}));
export const getIgMessages = (igsid: string) =>
  adminFetch<{ igsid: string; messages: IgMessage[] }>(`/api/admin/instagram/conversations/${encodeURIComponent(igsid)}/messages`);

export type CollabOffer = {
  id: string;
  channel: 'whatsapp' | 'instagram';
  senderId: string;
  handle: string;
  followers: number | null;
  avgViews: number | null;
  insightsSummary: string;
  proposedKind: 'percent' | 'nightly' | 'free';
  proposedValue: number;
  minNights: number;
  maxNights: number | null;
  maxGuests: number;
  allowPets: boolean;
  weekdaysOnly: boolean;
  stayFrom: string | null;
  stayTo: string | null;
  expiresOn: string;
  deliverablesNote: string | null;
  rationale: string;
  status: CollabOfferStatus;
  couponId: string | null;
  couponCode: string | null;
  offerText: string | null;
  sendError: string | null;
  createdAt: string;
};

export type CollabTraceLine = { at: string; channel: 'whatsapp' | 'instagram'; senderRef: string; handle: string | null; event: 'route' | 'engine' | 'proposal' | 'analysis'; detail: string };
export const getCollabTrace = () => adminFetch<{ trace: CollabTraceLine[] }>('/api/admin/collab/trace');
export const getCollabOffers = () => adminFetch<{ offers: CollabOffer[] }>('/api/admin/collab/offers');
export const reviewCollabOfferApi = (id: string, action: 'approve' | 'reject') =>
  adminFetch<{ ok: boolean; status: string; text: string; offer?: CollabOffer }>(
    `/api/admin/collab/offers/${encodeURIComponent(id)}/review`,
    json('POST', { action }),
  );
/** Owner-typed reply, inside the 24h window only. Throws AdminApiError with the server's reason. */
export const sendIgReply = (igsid: string, text: string) =>
  adminFetch<{ sent: true; igsid: string; state: 'human'; warning?: string }>(`/api/admin/instagram/conversations/${encodeURIComponent(igsid)}/reply`, json('POST', { text }));
export const setIgConversationState = (igsid: string, state: 'bot' | 'human') =>
  adminFetch<{ igsid: string; state: 'bot' | 'human' }>(`/api/admin/instagram/conversations/${encodeURIComponent(igsid)}/state`, json('POST', { state }));

/* -------------------------------------------------- caretaker console */

export type CaretakerMessageKind = 'salary_credited' | 'bonus_credited' | 'day_off' | 'notice';
export type CaretakerFieldSpec = {
  key: string;
  label: string;
  type: 'month' | 'date' | 'choice' | 'text' | 'longtext';
  required: boolean;
  options?: readonly string[];
  max?: number;
  hint?: string;
};
export type CaretakerTemplate = { kind: CaretakerMessageKind; title: string; description: string; fields: CaretakerFieldSpec[] };
export type CaretakerMessage = {
  id: string;
  kind: CaretakerMessageKind;
  fields: Record<string, string>;
  body: string;
  toPhone: string;
  via: 'web' | 'app';
  createdAt: string;
  sentAt: string | null;
};
export type CaretakerConsole = {
  caretaker: { name: string | null; phone: string };
  signature: string;
  templates: CaretakerTemplate[];
  /** Today in India, YYYY-MM-DD: the default "paid on" date. */
  today: string;
  history: CaretakerMessage[];
};
export type CaretakerDraft = { kind: CaretakerMessageKind; fields: Record<string, string> };

export const getCaretakerConsole = () => adminFetch<CaretakerConsole>('/api/admin/caretaker/messages');
export const previewCaretakerMessage = (draft: CaretakerDraft) =>
  adminFetch<{ body: string }>('/api/admin/caretaker/messages/preview', json('POST', draft));
/** Saves it to the history and returns the wa.me link that opens your WhatsApp on her chat with it typed. */
export const createCaretakerMessage = (draft: CaretakerDraft) =>
  adminFetch<{ message: CaretakerMessage; whatsappUrl: string }>('/api/admin/caretaker/messages', json('POST', draft));
export const markCaretakerMessageSent = (id: string) =>
  adminFetch<CaretakerMessage>(`/api/admin/caretaker/messages/${encodeURIComponent(id)}/sent`, json('POST'));

/* --------------------------------------- bookings: inform the caretaker */

export type BookingAlertKind = 'new_booking' | 'checkin_eve' | 'checkout_eve' | 'cancelled';
export type CaretakerBookingMessage = {
  kind: BookingAlertKind;
  label: string;
  /** The WhatsApp text. Never carries an amount. */
  text: string;
  whatsappUrl: string | null;
  done: { status: 'sent' | 'skipped'; at: string | null; how: 'manual' | 'automatic' } | null;
};
export type CaretakerBookingCard = {
  bookingId: string;
  guestName: string | null;
  checkIn: string;
  checkOut: string;
  status: 'confirmed' | 'cancelled';
  source: string;
  when: string;
  suggested: BookingAlertKind | null;
  messages: CaretakerBookingMessage[];
};

/** Every booking that has not ended, with the messages you can send the caretaker about it. */
export const getCaretakerBookings = () => adminFetch<{ caretaker: string | null; cards: CaretakerBookingCard[] }>('/api/admin/caretaker/bookings');
/** Records that you sent (or chose to skip) one of those messages. */
export const markCaretakerBooking = (bookingId: string, kind: BookingAlertKind, outcome: 'sent' | 'skipped' = 'sent') =>
  adminFetch<{ ok: true; outcome: 'sent' | 'skipped' }>(
    `/api/admin/caretaker/${encodeURIComponent(bookingId)}/${encodeURIComponent(kind)}`,
    json('POST', { outcome }),
  );

/* ----------------------------------------------------- month calendar */

export type CalendarDayStatus = 'past' | 'free' | 'booked' | 'blocked' | 'held';
export type CalendarDay = {
  date: string;
  weekday: number;
  status: CalendarDayStatus;
  source: string | null;
  label: string | null;
  checkIn: boolean;
  checkOut: boolean;
  pricePaise: number | null;
  peak: string | null;
  minNights: number | null;
};
export type CalendarMonth = {
  month: string;
  previous: string;
  next: string;
  today: string;
  days: CalendarDay[];
  summary: { bookedNights: number; heldNights: number; blockedNights: number; freeNights: number; occupancyAheadPercent: number | null };
};
/** month is YYYY-MM; omit it for this month. */
export const getCalendarMonth = (month?: string) =>
  adminFetch<CalendarMonth>(`/api/admin/calendar/month${month ? `?month=${encodeURIComponent(month)}` : ''}`);

/* --------------------------------------------------------------- alerts */

export type OwnerAlert = {
  id: string;
  event: OwnerEvent | 'test' | string;
  title: string;
  body: string;
  /** Console path to open: map it to an app screen (e.g. /admin/guests#payments → Payments). */
  href: string;
  createdAt: string;
  read: boolean;
  pushed: boolean;
  emailed: boolean;
};

export const getAlerts = (limit = 50) => adminFetch<{ alerts: OwnerAlert[]; unread: number }>(`/api/admin/alerts?limit=${limit}`);
/** Omit ids to mark everything read. */
export const markAlertsRead = (ids?: string[]) => adminFetch<void>('/api/admin/alerts/read', json('POST', ids ? { ids } : {}));
/** From the app: a test push to this phone. From the web: to every signed-in phone. */
export const sendTestAlert = () => adminFetch<{ sent: number; quiet: boolean; signedOutPhones: number }>('/api/admin/alerts/test', json('POST'));
