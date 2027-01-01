import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { channelPayment } from '@/lib/guest-file';
import { useLocation } from 'wouter';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { format, parseISO } from 'date-fns';
import {
  BellOff,
  CreditCard,
  Download,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CalendarPlus,
  Check,
  ChevronDown,
  ExternalLink,
  FileText,
  Inbox,
  Loader2,
  MessageCircle,
  Pencil,
  Phone,
  Plus,
  RefreshCw,
  Search,
  Send,
  Star,
  Timer,
  Trash2,
  Upload,
  Users,
  XCircle,
} from 'lucide-react';
import { adminFetch, useAdminSession, useLogout } from '@/lib/admin-api';
import { whatsappSendDecision } from '@/lib/whatsapp-send-mode';
import { getSettings } from '@workspace/admin-client';
import { SOURCE_LABELS, formatRupees, type BookingSource } from '@/lib/ledger-api';
import { CONFIG, asset } from '@/lib/site';
import { consentView } from '@/lib/marketing-consent';
import { useFocusTarget } from '@/hooks/use-focus-target';
import { BookingEditHistory } from '@/components/BookingEditHistory';
import { AdminBookPay } from '@/components/AdminBookPay';
import { EnquiryBookForm } from '@/components/EnquiryBookForm';
import { EnquiryDetailsForm, EMPTY_ENQUIRY_DETAILS, detailsBody, detailsFrom, type EnquiryDetailsValues } from '@/components/EnquiryDetailsForm';
import { preferredWhatsappUrl } from '@/lib/whatsapp-link';
import { StayInvoice, useInvoiceStatuses } from '@/components/StayInvoice';
import { AdminHeader } from '@/components/AdminHeader';
import { COMMON_REJECTION_REASONS, MIN_REJECTION_REASON, UPLOAD_INSTRUCTIONS, groupByGuest, idTypeLabel, prettyDeadline, type DocGuest } from '@/lib/id-upload';

const ENQUIRIES_KEY = ['/api/enquiries'];
const CONTACTS_KEY = ['/api/contacts'];
const GUEST_STAYS_KEY = ['/api/admin/guest-stays'];

/**
 * The house's published hours. The same two figures are in the house rules
 * page, in the LodgingBusiness structured data, and in
 * guest-onboarding-repo.ts, which anchors the 48-hour verification deadline to
 * check-in. The confirmation message below used to say 11:00 AM / 10:00 AM,
 * an hour early on both counts.
 */
const CHECK_IN_TIME = '12:00 PM';
const CHECK_OUT_TIME = '11:00 AM';

/**
 * The arrival pack as the owner keeps it in Admin → Guest info. Read at the
 * moment the check-in message is composed, so a changed Wi-Fi password or a
 * new caretaker number goes out without touching this file.
 */
type ArrivalInfo = {
  wifiSsid: string;
  wifiPassword: string;
  arrival: string;
  contacts: { label: string; name: string; phone: string }[];
};

/**
 * Files the owner attaches to the check-in chat by hand. A wa.me link can
 * carry text but not files, so these are downloaded as the chat opens and
 * dropped in with the paperclip. Add a file to /public and list it here.
 */
const CHECKIN_ATTACHMENTS = ['raj-kuthir-house-rules.pdf'];

type EnquiryStatus = 'new' | 'contacted' | 'converted' | 'closed';

/**
 * What this enquiry would be quoted at today, or why it cannot be priced.
 * Calculated server-side from the live rate plan so the owner sees the number
 * before deciding to send it.
 */
type QuoteResult =
  | {
      ok: true;
      checkIn: string;
      checkOut: string;
      nights: number;
      guests: number;
      totalPaise: number;
      advancePaise: number;
      balancePaise: number;
      /** True when this is the owner's agreed price, not the rate card. */
      agreed?: boolean;
      priceNote?: string | null;
    }
  | { ok: false; reason: string };

/**
 * Whether these dates are still being held. Derived server-side from the
 * quote and payment timestamps, so it is never stale and never needs
 * clearing — a hold that nobody attends to simply stops being one.
 */
type HoldState =
  | { state: 'none' }
  | { state: 'held'; expiresAt: string; hoursLeft: number }
  | { state: 'released'; expiresAt: string }
  | { state: 'paid'; paidAt: string };

type Enquiry = {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  checkIn: string | null;
  checkOut: string | null;
  adults: number | null;
  children: number | null;
  pets: number | null;
  requests: string | null;
  status: EnquiryStatus;
  createdAt: string;
  quote: QuoteResult;
  /** Set once a quote has actually reached the guest, never before. */
  quotedTotalPaise: number | null;
  quotedAdvancePaise: number | null;
  quoteSentAt: string | null;
  advancePaidAt: string | null;
  hold: HoldState;
  /** The booking this enquiry became, once it has become one. */
  convertedBookingId: string | null;
  /** Set when an open enquiry asks for nights already blocked or booked. */
  datesTaken?: { startDate: string; endDate: string; label: string } | null;
  /** Has stayed before (a past booking, or tagged "Repeat guest"). */
  returningGuest?: boolean;
  /** The WhatsApp reply, written by the server (lib/enquiry-followup.ts). */
  followUpText?: string;
  /** The owner's extra details (enquiry_terms). */
  childrenAges?: string | null;
  ownerNote?: string | null;
  agreedTotalPaise?: number | null;
  agreedAdvancePaise?: number | null;
  priceNote?: string | null;
};


/**
 * The client mirror of the server's ManagementGuestVerificationDTO.
 *
 * Deliberately has NO financial fields. buildManagementMessage below takes
 * only this type, so a rupee figure cannot be interpolated into a management
 * message without first adding a money field to this interface and to the
 * server whitelist that fills it — which is exactly the friction that is
 * wanted. A test asserts both.
 */
type ManagementGuestVerification = {
  guestName: string | null;
  guestPhone: string | null;
  checkIn: string;
  checkOut: string;
  documents: { count: number; submitted: number; verified: number; rejected: number };
  readiness: 'ready' | 'documents_submitted' | 'awaiting_documents' | 'deadline_passed' | 'blocked';
  verificationDeadline: string | null;
};

/**
 * One filed identity document, as the owner sees it.
 *
 * `verifiedBy` matters: 'auto:on-upload' means the document was accepted
 * because the upload completed, not because anybody looked at it. The panel
 * says so, because "Verified" meaning two different things without saying
 * which is how a caretaker ends up trusting a blank photograph.
 */
type GuestDocument = {
  id: string;
  documentType: string;
  documentNumber: string | null;
  originalFilename: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  status: 'pending' | 'submitted' | 'verified' | 'rejected';
  rejectionReason: string | null;
  uploadedAt: string | null;
  verifiedAt: string | null;
  verifiedBy: string | null;
  /** Which guest and side this file is; null for an upload made before IDs were grouped. */
  guest?: DocGuest | null;
};

const VERIFIED_ON_UPLOAD = 'auto:on-upload';

type GuestStay = {
  bookingId: string;
  reference: string | null;
  source: BookingSource;
  /** When the booking was recorded — the default sort, newest first. */
  createdAt: string;
  guestName: string | null;
  guestPhone: string | null;
  checkIn: string;
  checkOut: string;
  guests: number | null;
  pets: number | null;
  status: 'pending' | 'confirmed' | 'cancelled';
  grossPaise: number | null;
  receivedPaise: number | null;
  onboardingStatus: 'pending' | 'submitted' | 'verified' | 'expired' | 'blocked' | null;
  verificationDeadline: string | null;
  documents: { pending: number; submitted: number; verified: number; rejected: number };
  /** Guests named on the uploaded IDs, to set against `guests`. */
  guestsListed?: number | null;
  depositStatus?: 'none' | 'pending' | 'paid' | 'refunded' | 'refund_pending';
};

type Contact = {
  phone: string;
  name: string | null;
  email: string | null;
  stays: number;
  enquiryCount: number;
  lastStay: string | null;
  lastEnquiry: string | null;
  totalSpentPaise: number;
  marketingOptOut: boolean;
  marketingConsentAt?: string | null;
  marketingConsentSource?: string | null;
  note: string | null;
  tags: string | null;
  category?: string;
  categoryLabel?: string;
  crmTags?: string[];
  sources?: string[];
  city?: string | null;
  kycVerified?: boolean;
  depositStatus?: string;
  reviewRating?: number | null;
  whatsappPhone?: string | null;
};

const CRM_CATEGORIES: Array<{ id: string; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'enquiries', label: 'Enquiries' },
  { id: 'upcoming', label: 'Upcoming Bookings' },
  { id: 'checkin', label: 'Check-in' },
  { id: 'checkout', label: 'Check-out' },
  { id: 'past_guest', label: 'Past Bookings' },
  { id: 'quoted_hold', label: 'Quoted / Hold' },
  { id: 'active_lead', label: 'Active Lead' },
  { id: 'creator_collab', label: 'Creator / Collab' },
  { id: 'cancelled_only', label: 'Cancelled' },
  { id: 'caretaker', label: 'Caretaker' },
  { id: 'management', label: 'Management' },
  { id: 'general', label: 'General' },
];

const CRM_CATEGORY_STYLE: Record<string, string> = {
  enquiries: 'border-blue/40 bg-blue/10 text-blue',
  upcoming: 'border-primary/40 bg-primary/10 text-primary',
  checkin: 'border-green/40 bg-green/10 text-green',
  checkout: 'border-orange/40 bg-orange/10 text-orange',
  past_guest: 'border-border bg-secondary/40 text-foreground',
  quoted_hold: 'border-[#d8a24a]/40 bg-[#d8a24a]/15 text-[#8a6320]',
  active_lead: 'border-[#3b6e8c]/40 bg-[#3b6e8c]/10 text-[#26516b]',
  creator_collab: 'border-[#7a4b8c]/40 bg-[#7a4b8c]/10 text-[#5e3470]',
  cancelled_only: 'border-[#A65E45]/40 bg-[#A65E45]/10 text-[#A65E45]',
  caretaker: 'border-gray/40 bg-gray/10 text-gray',
  management: 'border-purple/40 bg-purple/10 text-purple',
  general: 'border-border bg-background text-muted-foreground',
};

const STATUS_STYLE: Record<EnquiryStatus, string> = {
  new: 'bg-primary/10 text-primary border-primary/30',
  contacted: 'bg-[#d8a24a]/15 text-[#8a6320] border-[#d8a24a]/40',
  converted: 'bg-[#7A8065]/15 text-[#4b5340] border-[#7A8065]/40',
  closed: 'bg-muted text-muted-foreground border-border',
};

const STATUSES: EnquiryStatus[] = ['new', 'contacted', 'converted', 'closed'];

const waLink = (phone: string, name: string | null) =>
  `https://wa.me/${waNumber(phone)}?text=${encodeURIComponent(
    `Hello ${name ?? ''}, this is Raj Kuthir Homestays – Sobuj Potro.`.replace(
      /\s+/g,
      ' ',
    ),
  )}`;

/** Stored numbers are often the bare 10 digits; wa.me needs the country code. */
function waNumber(phone: string): string {
  const digits = phone.replace(/\D/g, '').replace(/^0+/, '');
  return digits.length === 10 ? `91${digits}` : digits;
}

/**
 * Renders the WhatsApp button for a contact based on their booking status.
 * The send itself is the Cloud API in API mode, and the owner's own WhatsApp
 * in manual mode.
 */
function renderWhatsAppButton(
  contact: Contact,
  guestStays: { data?: { stays: GuestStay[] }; isError?: boolean } | undefined,
  openCheckinWhatsApp: (stay: GuestStay) => void,
  createOnboarding: { mutate: (vars: { stay: GuestStay; forceFresh?: boolean }) => void; isPending: boolean },
  freshFor: Record<string, boolean>,
): React.ReactNode {
  const matchingStays = (guestStays?.data?.stays ?? []).filter(
    (stay) => stay.guestPhone?.replace(/\D/g, '') === contact.phone.replace(/\D/g, ''),
  );
  const stay = matchingStays.find((item) => item.status !== 'cancelled') ?? matchingStays[0];
  const stayReady = Boolean(stay && stay.onboardingStatus === 'verified' && stay.documents.rejected === 0);

  if (stay) {
    const onClick = stayReady ? () => openCheckinWhatsApp(stay) : () => createOnboarding.mutate({ stay, forceFresh: freshFor[stay.bookingId] === true });
    return (
      <button
        type="button"
        onClick={onClick}
        disabled={createOnboarding.isPending || !stay.guestPhone}
        className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary-foreground disabled:opacity-40"
        data-testid={`button-whatsapp-contact-${contact.phone}`}
        title={stayReady
          ? 'Verification is complete — sends the check-in details on WhatsApp'
          : 'Send the booking confirmation and document-verification link on WhatsApp'}
      >
        <MessageCircle size={12} /> {stayReady ? 'Check-in WhatsApp' : 'WhatsApp'}
      </button>
    );
  }
  if (guestStays?.isError) {
    return (
      <button
        type="button"
        disabled
        className="inline-flex cursor-not-allowed items-center gap-1.5 rounded-lg border border-[#A65E45]/40 px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-[#A65E45] opacity-70"
        data-testid={`button-whatsapp-contact-${contact.phone}`}
        title="Guest stays could not be loaded, so the verification link cannot be attached"
      >
        <MessageCircle size={12} /> Unavailable
      </button>
    );
  }
  return (
    <a
      href={waLink(contact.phone, contact.name)}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary hover:border-primary"
      data-testid={`button-whatsapp-contact-${contact.phone}`}
      title="No booking found for this number — opens WhatsApp without a verification link"
    >
      <MessageCircle size={12} /> WhatsApp
    </a>
  );
}

/**
 * The WhatsApp follow-up for a website enquiry.
 *
 * Status picks the message: a "new" enquiry gets a proper first reply (with
 * an apology if it has waited more than a day), a "contacted" one gets a
 * short nudge. What the guest gave us shapes the wording: their dates if they
 * sent any, the quote if one has gone out. When their nights are already
 * blocked or booked (datesTaken from the server), it says so and points them
 * to the calendar instead.
 */
function buildEnquiryFollowUp(row: Enquiry): string {
  const first = row.name.trim().split(/\s+/)[0] || 'there';
  const dates =
    row.checkIn && row.checkOut
      ? `${format(parseISO(row.checkIn), 'd MMM')} – ${format(parseISO(row.checkOut), 'd MMM')}`
      : null;
  // Every reply states the refundable deposit (owner's rule), as the server's reply does.
  const sign = '\n\nRefundable security deposit: ₹2,500, paid online before check-in and refunded after check-out.\n\nWarm regards,\nTeam Raj Kuthir Homestays – Sobuj Potro';

  // The nights they asked for are already blocked or booked: say so plainly,
  // whatever the status, instead of asking them to confirm dates we cannot give.
  if (row.datesTaken && dates) {
    return (
      `Hi ${first}, thank you for your interest in Raj Kuthir Homestays – Sobuj Potro, Shantiniketan.\n\n` +
      `I'm sorry, the villa is already booked for ${dates}. ` +
      `If your dates are flexible, I'd be glad to host you on another day. Share the dates that suit you and I will send you the best direct rate.\n\n` +
      `See which dates are open: https://rajkuthirhomestays.casa/#availability${sign}`
    );
  }

  if (row.status === 'contacted') {
    if (row.quoteSentAt) {
      return (
        `Hi ${first}, just following up on the quote we sent${dates ? ` for ${dates}` : ''}. ` +
        `Happy to answer any questions or adjust the dates. Shall I confirm it for you?${sign}`
      );
    }
    return (
      `Hi ${first}, just checking in — happy to hold dates for you if you are still thinking about ` +
      `Shantiniketan this season. Send me your dates whenever you are ready 🙂${sign}`
    );
  }

  const waited = Date.now() - new Date(row.createdAt).getTime() > 24 * 60 * 60 * 1000;
  const ask = dates
    ? `You had asked about ${dates}. Let me know if those dates still work and how many of you are coming, and I will send you the best direct rate.`
    : `Are you still planning a trip? Share your dates and number of guests, and I will check availability and send you the best direct rate.`;
  return (
    `Hi ${first}, this is Raj Kuthir Homestays – Sobuj Potro, Shantiniketan. ` +
    `Thank you for getting in touch${waited ? ' — and sorry we did not get back sooner' : ''}!\n\n` +
    `${ask}\n\n` +
    `• The entire 2-bedroom villa is yours: 2 AC bedrooms, private garden, parking, Wi-Fi\n` +
    `• Pets welcome\n` +
    `• Booking direct costs less than the booking apps\n` +
    `• Food: Cafe Soi in the villa grounds serves breakfast, Bengali home cooking, tea and snacks (menu: https://rajkuthirhomestays.casa/cafe-soi-shantiniketan). Home-cooked meals from the caretaker depend on availability and need prior notice.\n` +
    `• Photos: https://rajkuthirhomestays.casa/gallery\n` +
    `• Rates: https://rajkuthirhomestays.casa/rates\n` +
    `• Live availability: https://rajkuthirhomestays.casa/#availability${sign}`
  );
}

function enquiryFollowUpUrl(row: Enquiry): string {
  return `https://wa.me/${waNumber(row.phone)}?text=${encodeURIComponent(row.followUpText ?? buildEnquiryFollowUp(row))}`;
}

// Admin tables scroll inside their own box with the header pinned, so a long
// list never makes the whole console scroll past everything below it.
const TABLE_SCROLL = 'mt-4 max-h-[70vh] overflow-auto overscroll-contain rounded-2xl border border-border bg-card';
const TABLE_HEAD = 'sticky top-0 z-10 bg-card shadow-[0_1px_0_hsl(var(--border))]';
const ACT_BTN = 'inline-flex shrink-0 items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-[.07em] text-primary transition-colors hover:border-primary disabled:cursor-not-allowed disabled:opacity-40';
const ACT_PRIMARY = 'inline-flex shrink-0 items-center gap-1 rounded-lg border border-primary bg-primary px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-[.07em] text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40';
const ICON_BTN = 'grid h-8 w-8 shrink-0 place-items-center rounded-full border border-border text-primary transition-colors hover:border-primary';

const lastTen = (phone: string | null | undefined) => (phone ?? '').replace(/\D/g, '').slice(-10);

/**
 * The Guests page. With `phone` it shows one guest only, for the Front desk's record: `part` "enquiries" is
 * their enquiries and quotes, "stays" their stays and check-in readiness. Every button works as on the page.
 */
export default function AdminGuests() {
  return <GuestsView />;
}

export function GuestsView({ phone, part }: { phone?: string; part?: 'enquiries' | 'stays' }) {
  const embedded = phone !== undefined;
  const guestKey = lastTen(phone);
  const [, navigate] = useLocation();
  const session = useAdminSession();
  const logout = useLogout();
  const queryClient = useQueryClient();
  const signedIn = session.data?.signedIn === true;
  const [contactFilter, setContactFilter] = useState<string>('all');
  const [contactSearch, setContactSearch] = useState('');
  const [scrapeStatus, setScrapeStatus] = useState<string | null>(null);

  useEffect(() => {
    if (session.isSuccess && !signedIn) {
      navigate('/admin/login', { replace: true });
    }
  }, [session.isSuccess, signedIn, navigate]);

  const enquiries = useQuery({
    queryKey: ENQUIRIES_KEY,
    queryFn: () =>
      adminFetch<{ enquiries: Enquiry[]; quotingReady: boolean }>(
        '/api/enquiries',
      ),
    enabled: signedIn,
    retry: false,
  });

  const contacts = useQuery({
    queryKey: CONTACTS_KEY,
    queryFn: () => adminFetch<{ contacts: Contact[] }>('/api/contacts'),
    enabled: signedIn,
    retry: false,
  });

  const settings = useQuery({
    queryKey: ['/api/admin/settings'],
    queryFn: () => getSettings(),
    enabled: signedIn,
    retry: false,
  });

  // Manual mode is the owner's own choice: messages wait in the outbox and go
  // from their personal WhatsApp. API mode means the Cloud API only — the
  // console never quietly opens the owner's phone instead, because that would
  // reach the guest as a different message from a different number, and the
  // reason the send failed would be lost.
  const whatsappDecision = whatsappSendDecision({
    mode: settings.data?.whatsapp?.mode?.value,
    ready: settings.data?.whatsapp?.readiness?.ready === true,
    missing: settings.data?.whatsapp?.readiness?.missing,
  });
  const whatsappMode = whatsappDecision.path;
  const whatsappApiEnabled = whatsappMode === 'api' && whatsappDecision.blockedReason === null;

  const guestStays = useQuery({
    queryKey: GUEST_STAYS_KEY,
    queryFn: () => adminFetch<{ stays: GuestStay[] }>('/api/admin/guest-stays'),
    enabled: signedIn,
    retry: false,
  });

  // Invoice number and check-out email status for every stay listed.
  const invoices = useInvoiceStatuses((guestStays.data?.stays ?? []).map((stay) => stay.bookingId));

  // State for the force fresh token toggle
  // Per stay: one shared boolean ticked the box on every row.
  const [freshFor, setFreshFor] = useState<Record<string, boolean>>({});

  const createOnboarding = useMutation({
    mutationFn: async ({ stay, forceFresh }: { stay: GuestStay; forceFresh?: boolean }) => {
      if (!stay.guestPhone) throw new Error('This booking has no guest mobile number.');

      // API mode means the Cloud API only. There is no quiet fall back to the
      // owner's personal WhatsApp: that would reach the guest as a different
      // message from a different number, and the reason for the failure would
      // be lost. Manual mode still opens WhatsApp, because that is the mode
      // the owner chose.
      if (whatsappMode === 'api') {
        if (!whatsappApiEnabled) throw new Error(whatsappDecision.blockedReason ?? 'The WhatsApp Business API is not ready yet.');

        const result = await adminFetch<{ url: string; verificationDeadline: string }>(
          `/api/admin/guest-stays/${stay.bookingId}/onboarding`,
          { method: 'POST', body: JSON.stringify({}) },
        );
        // The "Upload ID" button's URL ends in a fresh pre-arrival token.
        const token = result.url.split('#')[1];
        if (!token) throw new Error('The verification link had no token, so there was nothing to send.');

        const phone = waNumber(stay.guestPhone); // E.164 format with country code (e.g., 919876543210)
        const guestName = stay.guestName || 'Guest';
        const arrive = format(parseISO(stay.checkIn), 'd MMM');
        await adminFetch(
          '/api/admin/whatsapp/send-template',
          {
            method: 'POST',
            body: JSON.stringify({
              phone,
              // Omit templateName to let the server resolve the active verification template.
              params: [guestName, arrive],
              urlButtonParam: token,
              forceFreshToken: forceFresh === true,
              // The server picks the stay by phone otherwise, which can be another stay of the same guest.
              bookingId: stay.bookingId,
            }),
          },
        );
        return result;
      }

      // Manual mode: the owner's own WhatsApp.
      const result = await adminFetch<{ url: string; verificationDeadline: string }>(
        `/api/admin/guest-stays/${stay.bookingId}/onboarding`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      const message = buildGuestWhatsAppMessage(stay, result.url);
      window.open(
        `https://wa.me/${waNumber(stay.guestPhone)}?text=${encodeURIComponent(message)}`,
        '_blank',
        'noopener,noreferrer',
      );
      return result;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: GUEST_STAYS_KEY }),
  });

  // A deposit paid outside the deposit page: UPI to you (its reference), or a Razorpay link or QR (its pay_ id).
  const markDepositPaidViaUpi = useMutation({
    mutationFn: async ({ bookingId, upiRef }: { bookingId: string; upiRef?: string }) =>
      adminFetch<{ ok: boolean; amountPaise: number }>(`/api/admin/deposits/${bookingId}/paid`, {
        method: 'POST',
        body: JSON.stringify({ reference: upiRef }),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: GUEST_STAYS_KEY }),
    onError: (error) => window.alert(error instanceof Error ? error.message : 'Could not record the deposit.'),
  });

  // The guest has arrived: the Pay deposit message goes now instead of at 12 noon (owner's flow, step 6).
  const guestArrived = useMutation({
    mutationFn: async (bookingId: string) =>
      adminFetch<{ ok: boolean; phoneEnd: string }>(`/api/admin/bookings/${bookingId}/arrived`, { method: 'POST', body: JSON.stringify({}) }),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: GUEST_STAYS_KEY });
      window.alert(`The deposit link is going to the guest's WhatsApp (number ending ${result.phoneEnd}).`);
    },
    onError: (error) => window.alert(error instanceof Error ? error.message : 'Could not send the deposit link.'),
  });

  // Refund from the 11 am check-out, after the caretaker's check; damages come off at the house-rules amounts.
  const refundDeposit = useMutation({
    mutationFn: async (input: { bookingId: string; deductRupees: number; deductReason: string; upiRef?: string }) =>
      adminFetch<{ ok: boolean; refundPaise: number; deductionPaise: number; recordedUpi: number }>(`/api/admin/deposits/${input.bookingId}/refund`, {
        method: 'POST',
        body: JSON.stringify({ ...input, caretakerChecked: true }),
      }),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: GUEST_STAYS_KEY });
      const partly = result.deductionPaise > 0 ? 'No WhatsApp goes to the guest, because the approved message says ₹2,500: tell them the amount yourself.' : null;
      window.alert(
        result.recordedUpi
          ? `Recorded: ₹${(result.refundPaise / 100).toLocaleString('en-IN')} paid back by UPI. ${partly ?? 'The guest gets the refund message.'}`
          : `Refund of ₹${(result.refundPaise / 100).toLocaleString('en-IN')} started in Razorpay (5 to 7 working days). ${partly ?? 'The guest gets the refund message once Razorpay processes it.'}`,
      );
    },
    onError: (error) => window.alert(error instanceof Error ? error.message : 'Could not refund the deposit.'),
  });

  /**
   * The check-in message, for a guest whose verification is done.
   *
   * Everything goes in the message itself — Wi-Fi, arrival notes, contacts —
   * rather than behind a link the guest has to open and log in to. The house
   * PDFs download as the chat opens, for the owner to attach.
   *
   * The chat window is opened before the arrival pack is fetched: a window
   * opened after an await is treated as a pop-up and blocked.
   */
  const [attachHint, setAttachHint] = useState<string | null>(null);
  const [downloadingPack, setDownloadingPack] = useState<string | null>(null);
  const [sendingManagementPack, setSendingManagementPack] = useState<string | null>(null);

  const openCheckinWhatsApp = async (stay: GuestStay) => {
    if (!stay.guestPhone) throw new Error('This booking has no guest mobile number.');

    // API mode means the Cloud API only: a failure is reported to the owner
    // instead of quietly opening their personal WhatsApp, which would send
    // the guest a different message from a different number.
    if (whatsappMode === 'api') {
      if (!whatsappApiEnabled) throw new Error(whatsappDecision.blockedReason ?? 'The WhatsApp Business API is not ready yet.');

      const phone = waNumber(stay.guestPhone); // E.164 format with country code
      const guestName = stay.guestName || 'Guest';
      const caretakerPhone = CONFIG.caretakerPhone || '917872685558';
      await adminFetch(
        '/api/admin/whatsapp/send-template',
        {
          method: 'POST',
          body: JSON.stringify({
            phone,
            templateName: 'rk_checkin_welcome',
            params: [guestName, caretakerPhone],
            // The server endpoint will handle PDF upload for checkin_welcome
          }),
        },
      );
      // Still download the attachments, so the owner has them to hand.
      for (const file of CHECKIN_ATTACHMENTS) {
        const link = document.createElement('a');
        link.href = asset(file);
        link.download = file;
        document.body.appendChild(link);
        link.click();
        link.remove();
      }
      setAttachHint(stay.bookingId);
      return;
    }

    // Manual mode: the owner's own WhatsApp.
    const chat = window.open('', '_blank');

    let info: ArrivalInfo | null = null;
    try {
      info = await adminFetch<ArrivalInfo>('/api/admin/guest-info');
    } catch {
      // Still send the message: it falls back to the host and caretaker
      // numbers, and the owner can paste the Wi-Fi in by hand.
      info = null;
    }

    const message = buildCheckinWhatsAppMessage(stay, info);
    const url = `https://wa.me/${waNumber(stay.guestPhone)}?text=${encodeURIComponent(message)}`;
    if (chat) {
      chat.opener = null;
      chat.location.href = preferredWhatsappUrl(url);
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }

    for (const file of CHECKIN_ATTACHMENTS) {
      const link = document.createElement('a');
      link.href = asset(file);
      link.download = file;
      document.body.appendChild(link);
      link.click();
      link.remove();
    }
    setAttachHint(stay.bookingId);
  };

  /**
   * The check-in button lives in two places (the guest table and the contact
   * table). Both report a failure the same way: the reason from the server,
   * never a silent fall back to the owner's personal WhatsApp.
   */
  const sendCheckinWhatsApp = (stay: GuestStay) =>
    openCheckinWhatsApp(stay).catch((e) =>
      window.alert(e instanceof Error ? e.message : 'Could not send the check-in message.'),
    );

  /**
   * Asks the server for a management access link AND the management view of
   * the booking.
   *
   * The `management` half is the important part: it is a
   * ManagementGuestVerificationDTO built server-side from whitelisted columns,
   * so the financial fields on `stay` are not merely unused here, they are
   * never sent on this path. The message below is composed from the DTO only
   * — `stay` is used for nothing but its bookingId.
   */
  const prepareManagement = useMutation({
    mutationFn: async (stay: GuestStay) => {
      const result = await adminFetch<{
        url: string;
        expiresAt: string;
        management: ManagementGuestVerification;
        managementWhatsapp: string | null;
      }>(
        `/api/admin/guest-stays/${stay.bookingId}/management-access`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      return result;
    },
  });

  const managementSubject = (dto: ManagementGuestVerification) =>
    `Sobuj Potro — Guest Arrival / Verification — ${dto.guestName ?? 'Guest'}`;

  const openManagementWhatsApp = async (stay: GuestStay) => {
    setSendingManagementPack(stay.bookingId);
    try {
      const result = await adminFetch<{ sent: true; providerMessageId: string; recipient: string; filename: string }>(
        `/api/admin/guest-stays/${stay.bookingId}/management-pack/send`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      window.alert(`Guest ID PDF accepted by WhatsApp for ${result.recipient}. Message ID: ${result.providerMessageId}`);
    } finally {
      setSendingManagementPack(null);
    }
  };

  const openManagementEmail = async (stay: GuestStay) => {
    const result = await prepareManagement.mutateAsync(stay);
    const message = buildManagementMessage(result.management, result.url);
    // No management address is committed: the mail client lets the owner pick
    // the management recipient while the subject/body are already prepared.
    window.location.href = `mailto:?subject=${encodeURIComponent(managementSubject(result.management))}&body=${encodeURIComponent(message)}`;
  };

  const downloadManagementPack = async (stay: GuestStay) => {
    setDownloadingPack(stay.bookingId);
    try {
      const response = await fetch(`/api/admin/guest-stays/${stay.bookingId}/management-pack.pdf`, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error ?? 'Could not create the complete guest ID PDF.');
      }
      const disposition = response.headers.get('Content-Disposition') ?? '';
      const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? 'guest-ids.pdf';
      const blobUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    } finally {
      setDownloadingPack(null);
    }
  };

  const openManagementBoth = async (stay: GuestStay) => {
    await openManagementWhatsApp(stay);
    const result = await prepareManagement.mutateAsync(stay);
    const message = buildManagementMessage(result.management, result.url);
    window.location.href = `mailto:?subject=${encodeURIComponent(managementSubject(result.management))}&body=${encodeURIComponent(message)}`;
  };

  /**
   * Which stay's documents are open beneath its row, and why the owner is
   * about to reject them.
   *
   * The reason is per-stay rather than one shared box: opening a second stay
   * while half a sentence is typed into the first must not carry that sentence
   * across and reject the wrong guest's papers with the wrong explanation.
   */
  const [openDocuments, setOpenDocuments] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState<Record<string, string>>({});

  /*
   * Add a lead by hand — a phone call, a walk-in ask. Only name and phone are
   * required, matching the public form: this is for capturing a lead fast,
   * not for recording a booking (bookings come from the channel import, on
   * the Earnings page, never typed in here).
   */
  const [addingEnquiry, setAddingEnquiry] = useState(false);
  const [addFormKey, setAddFormKey] = useState(0);
  const [editingEnquiry, setEditingEnquiry] = useState<string | null>(null);
  const [openEnquiry, setOpenEnquiry] = useState<string | null>(null);

  // Said once, right after Add, when the nights entered are already taken.
  const [addedClash, setAddedClash] = useState<string | null>(null);

  const createEnquiry = useMutation({
    mutationFn: (values: EnquiryDetailsValues) =>
      adminFetch<{ id: string; datesTaken?: { startDate: string; endDate: string; label: string } | null }>('/api/admin/enquiries', {
        method: 'POST',
        body: JSON.stringify({
          ...detailsBody(values),
          checkIn: values.checkIn || undefined,
          checkOut: values.checkOut || undefined,
        }),
      }),
    onSuccess: (data) => {
      const taken = data?.datesTaken;
      setAddedClash(
        taken
          ? `Saved — but ${format(parseISO(taken.startDate), 'd MMM')} → ${format(parseISO(taken.endDate), 'd MMM yyyy')} is already taken (${taken.label}). If this is the guest who booked, mark the enquiry Converted.`
          : null,
      );
      setAddFormKey((k) => k + 1);
      setAddingEnquiry(false);
      void queryClient.invalidateQueries({ queryKey: ENQUIRIES_KEY });
    },
  });

  // Correcting or completing an enquiry: party, ages, notes, the agreed price.
  const editEnquiry = useMutation({
    mutationFn: ({ id, values }: { id: string; values: EnquiryDetailsValues }) =>
      adminFetch(`/api/enquiries/${id}`, { method: 'PATCH', body: JSON.stringify(detailsBody(values)) }),
    onSuccess: () => {
      setEditingEnquiry(null);
      void queryClient.invalidateQueries({ queryKey: ENQUIRIES_KEY });
    },
  });

  /*
   * Guest details, editable at any time.
   *
   * OTA bookings parsed from email (MakeMyTrip, Booking.com) arrive with the
   * guest's number masked or missing, and without a number the guest cannot
   * be sent the verification link, the review ask or anything else. The
   * PATCH /api/bookings/:id route already accepted these fields; nothing on
   * screen used it. Dates, status and money are deliberately not here — they
   * move availability and the ledger, and stay on the Earnings page.
   */
  const [stayOrder, setStayOrder] = useState<{ key: StaySortKey; dir: 'asc' | 'desc' }>({ key: 'stay', dir: 'asc' });
  const sortedStays = sortStays(
    (guestStays.data?.stays ?? []).filter((stay) => !embedded || (guestKey.length === 10 && lastTen(stay.guestPhone) === guestKey)),
    stayOrder.key,
    stayOrder.dir,
  );
  // Deep links from the dashboard tile (#stays) and the activity bell
  // (#stay-<id>, #enquiry-<id>) land on the exact row.
  useFocusTarget((id) =>
    id.startsWith('stay-') ? 'stays' : id.startsWith('enquiry-') ? 'enquiries' : id.startsWith('payment-') ? 'payments' : null,
  );
  const sortBy = (key: StaySortKey) =>
    setStayOrder((current) =>
      current.key === key
        ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: STAY_SORT_FIRST_DIR[key] },
    );

  const [editingStay, setEditingStay] = useState<string | null>(null);
  const [details, setDetails] = useState({ guestName: '', guestPhone: '', guests: '', pets: '', checkIn: '', checkOut: '', gross: '', received: '' });

  const startEditing = (stay: GuestStay) => {
    setDetails({
      guestName: stay.guestName ?? '',
      guestPhone: stay.guestPhone ?? '',
      guests: stay.guests === null ? '' : String(stay.guests),
      pets: stay.pets === null ? '' : String(stay.pets),
      checkIn: stay.checkIn,
      checkOut: stay.checkOut,
      gross: stay.grossPaise === null ? '' : String(stay.grossPaise / 100),
      received: stay.receivedPaise === null ? '' : String(stay.receivedPaise / 100),
    });
    setEditingStay(stay.bookingId);
  };

  const saveDetails = useMutation({
    mutationFn: (bookingId: string) =>
      adminFetch(`/api/bookings/${bookingId}`, {
        method: 'PATCH',
        // An amount left empty is left as it was, never cleared.
        body: JSON.stringify({
          guestName: details.guestName,
          guestPhone: details.guestPhone,
          guests: details.guests,
          pets: details.pets,
          checkIn: details.checkIn,
          checkOut: details.checkOut,
          ...(details.gross.trim() ? { gross: details.gross } : {}),
          ...(details.received.trim() ? { received: details.received } : {}),
        }),
      }),
    onSuccess: () => {
      setEditingStay(null);
      void queryClient.invalidateQueries();
    },
  });

  /**
   * Cancels a stay from the edit row: what the owner keeps after any refund,
   * and a note. Cancelled stays stop blocking dates, so the nights reopen on
   * every channel at the next calendar sync (same as the cancel_booking tool).
   */
  const [cancelling, setCancelling] = useState<{ id: string; kept: string; note: string } | null>(null);
  const cancelStay = useMutation({
    mutationFn: (draft: { id: string; kept: string; note: string }) =>
      adminFetch(`/api/bookings/${draft.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'cancelled', received: draft.kept || '0', note: draft.note }),
      }),
    onSuccess: () => {
      setCancelling(null);
      setEditingStay(null);
      void queryClient.invalidateQueries();
    },
  });

  const documents = useQuery({
    queryKey: [...GUEST_STAYS_KEY, openDocuments, 'documents'],
    queryFn: () =>
      adminFetch<{ documents: GuestDocument[] }>(
        `/api/admin/guest-stays/${openDocuments}/documents`,
      ),
    enabled: signedIn && Boolean(openDocuments),
    retry: false,
  });

  const rejectDocuments = useMutation({
    mutationFn: ({ bookingId, reason, slot }: { bookingId: string; reason: string; slot: number | null }) =>
      adminFetch<{ rejected: number }>(`/api/admin/guest-stays/${bookingId}/reject`, {
        method: 'POST',
        body: JSON.stringify(slot === null ? { reason } : { reason, slot }),
      }),
  });

  /**
   * Reject, then re-send — in that order, and only sending if the rejection
   * actually landed.
   *
   * Doing it the other way round would send the guest a link while their old
   * documents still read as verified, so a caretaker checking the stay in that
   * gap would be told everything was in order.
   */
  const moveDocument = async (bookingId: string, documentId: string, to: string) => {
    const guestName = to === 'new' ? window.prompt("The guest's name, as on the ID:")?.trim() : undefined;
    if (!to || (to === 'new' && !guestName)) return;
    if (!window.confirm('Move this file? If every booked guest then has a verified ID, messages held for the IDs are sent to the guest now.')) return;
    await adminFetch(`/api/admin/guest-stays/${bookingId}/documents/${documentId}/move`, {
      method: 'POST',
      body: JSON.stringify(to === 'new' ? { guestName } : { slot: Number(to) }),
    });
    await queryClient.invalidateQueries({ queryKey: GUEST_STAYS_KEY });
    await documents.refetch();
  };

  /**
   * Reject one guest's ID (or, for an earlier ungrouped upload, all of it),
   * then open WhatsApp naming exactly which guest must re-upload and why.
   */
  const rejectAndResend = async (stay: GuestStay, slot: number | null) => {
    const key = `${stay.bookingId}:${slot ?? 'all'}`;
    const reason = (rejectReason[key] ?? '').trim();
    if (!stay.guestPhone) throw new Error('This booking has no guest mobile number.');
    // The WhatsApp tab is opened now, while the click still counts as the
    // user's, and pointed at the message once the link exists.
    const tab = window.open('about:blank', '_blank');
    try {
      await rejectDocuments.mutateAsync({ bookingId: stay.bookingId, reason, slot });
      setRejectReason((current) => ({ ...current, [key]: '' }));
      // Mints a fresh token and moves the deadline if it had passed.
      const link = await adminFetch<{ url: string; verificationDeadline: string }>(
        `/api/admin/guest-stays/${stay.bookingId}/onboarding`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      let text: string;
      if (slot === null) {
        text = buildDocumentsRejectedMessage(stay, reason, link.url, link.verificationDeadline);
      } else {
        const fresh = await adminFetch<{ documents: GuestDocument[] }>(`/api/admin/guest-stays/${stay.bookingId}/documents`);
        const groups = groupByGuest(fresh.documents).filter((g) => g.slot !== null);
        text = buildGuestIdsRejectedMessage(
          stay,
          groups.filter((g) => g.rejected).map((g) => ({ slot: g.slot!, name: g.name ?? `Guest ${g.slot}`, reason: g.reason ?? reason })),
          groups.filter((g) => !g.rejected).map((g) => g.name ?? `Guest ${g.slot}`),
          link.url,
          link.verificationDeadline,
        );
      }
      const href = `https://wa.me/${waNumber(stay.guestPhone)}?text=${encodeURIComponent(text)}`;
      if (tab) tab.location.href = href;
      else window.open(href, '_blank', 'noopener,noreferrer');
    } catch (error) {
      tab?.close();
      throw error;
    }
    await queryClient.invalidateQueries({ queryKey: GUEST_STAYS_KEY });
    await documents.refetch();
  };

  const verifyDocuments = useMutation({
    mutationFn: ({ bookingId, verified }: { bookingId: string; verified: boolean }) =>
      adminFetch(`/api/admin/guest-stays/${bookingId}/verify`, {
        method: 'POST',
        body: JSON.stringify({ verified }),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: GUEST_STAYS_KEY }),
  });

  // Manual document upload for admin
  const [manualUploadOpen, setManualUploadOpen] = useState<string | null>(null);
  const [manualUploadForm, setManualUploadForm] = useState<Record<string, {
    files: File[];
  }>>({});

  const manualUpload = useMutation({
    mutationFn: async ({ bookingId, files }: { bookingId: string; files: File[] }) => {
      const formData = new FormData();
      for (const file of files) formData.append('file', file, file.name);
      return adminFetch<{ ok: boolean; uploaded: number; assignments: Array<{ filename: string; slot: number; side: string; guestName: string; documentType: string }> }>(
        `/api/admin/guest-stays/${bookingId}/documents/stack`,
        {
          method: 'POST',
          body: formData,
          // Don't set Content-Type - let browser set it with boundary for multipart
        },
      );
    },
    onSuccess: (_, { bookingId }) => {
      queryClient.invalidateQueries({ queryKey: GUEST_STAYS_KEY });
      documents.refetch();
      setManualUploadForm((prev) => ({ ...prev, [bookingId]: { files: [] } }));
    },
    onError: (error) => {
      window.alert(error instanceof Error ? error.message : 'Upload failed');
    },
  });

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ENQUIRIES_KEY });
    queryClient.invalidateQueries({ queryKey: CONTACTS_KEY });
  };

  const setStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: EnquiryStatus }) =>
      adminFetch(`/api/enquiries/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      }),
    onSuccess: refresh,
  });

  /**
   * Sends the quote.
   *
   * With the WhatsApp Business API configured the server delivers it and
   * there is nothing more to do. Without it the server returns the composed
   * message as a wa.me link and this opens it, which is how quotes actually
   * go out today.
   *
   * The window is opened synchronously inside the mutation, not in onSuccess,
   * because Safari and mobile browsers block window.open once the call stack
   * has left the click that triggered it.
   */
  const sendQuote = useMutation({
    mutationFn: async (id: string) => {
      const result = await adminFetch<{
        delivery: 'api' | 'manual_whatsapp';
        whatsappUrl: string | null;
      }>(`/api/enquiries/${id}/quote`, {
        method: 'POST',
        body: JSON.stringify({}),
      });

      /*
        window.open returns null when a popup blocker stops it — and desktop
        Chrome stops it routinely. The server has ALREADY recorded the quote as
        sent by this point, so failing to notice left the owner stranded: no
        WhatsApp, and no Send quote button either, because the button hides
        itself the moment quoteSentAt is set.

        So the result is checked, and a blocked popup is reported rather than
        swallowed. The link is handed back to the caller either way, and the
        row offers it as an ordinary anchor — a click on a real link is never
        popup-blocked.
      */
      let opened = true;
      if (result.delivery === 'manual_whatsapp' && result.whatsappUrl) {
        opened = window.open(result.whatsappUrl, '_blank', 'noopener,noreferrer') !== null;
      }

      return { ...result, opened };
    },
    onSuccess: refresh,
  });

  /**
   * Turns a won enquiry into a booking.
   *
   * The server refuses with 409 if the dates have been taken since the enquiry
   * arrived, or if this enquiry has already been converted — both are shown to
   * the owner rather than swallowed, because the answer in each case is a
   * decision only they can make.
   */
  const convertEnquiry = useMutation({
    mutationFn: (id: string) =>
      adminFetch<{ booking: { reference: string | null; status: string } }>(
        `/api/enquiries/${id}/convert`,
        { method: 'POST', body: JSON.stringify({}) },
      ),
    onSuccess: () => {
      refresh();
      // The new booking has to appear in the readiness panel too — that list
      // is what the verification links are sent from.
      queryClient.invalidateQueries({ queryKey: GUEST_STAYS_KEY });
    },
  });

  /**
   * Withdraws a quote that was recorded but never actually sent.
   *
   * The manual path has to assume the owner pressed send in WhatsApp, because
   * nothing here can see that. This is the escape hatch that makes the
   * assumption safe — without it an abandoned send would hold the dates
   * against nobody until the hold ends.
   */
  const withdrawQuote = useMutation({
    mutationFn: (id: string) =>
      adminFetch(`/api/enquiries/${id}/quote`, { method: 'DELETE' }),
    onSuccess: refresh,
  });

  const confirmManualQuoteSend = useMutation({
    mutationFn: (id: string) =>
      adminFetch(`/api/enquiries/${id}/quote/confirm-manual-send`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: refresh,
  });

  const setAdvancePaid = useMutation({
    mutationFn: ({ id, paid, amountRupees }: { id: string; paid: boolean; amountRupees?: number }) =>
      adminFetch(`/api/enquiries/${id}/advance-received`, {
        method: 'POST',
        body: JSON.stringify({ paid, amountRupees }),
      }),
    onSuccess: refresh,
    onError: (error) => window.alert(error instanceof Error ? error.message : 'Could not record the payment.'),
  });

  const removeEnquiry = useMutation({
    mutationFn: (id: string) =>
      adminFetch(`/api/enquiries/${id}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });

  const setOptOut = useMutation({
    mutationFn: ({ phone, optOut }: { phone: string; optOut: boolean }) =>
      adminFetch(`/api/contacts/${phone}`, {
        method: 'PATCH',
        body: JSON.stringify({ marketingOptOut: optOut }),
      }),
    onSuccess: refresh,
  });

  const scrapeCrm = useMutation({
    mutationFn: () =>
      adminFetch<{
        totalGuests: number;
        syncedContacts: number;
        updatedWaConversations: number;
      }>('/api/admin/crm/scrape', { method: 'POST' }),
    onSuccess: (data) => {
      setScrapeStatus(
        `Synced ${data.totalGuests} categorized guests (${data.syncedContacts} contacts, ${data.updatedWaConversations} WhatsApp threads updated).`,
      );
      refresh();
    },
  });

  if (session.isLoading || (session.isSuccess && !signedIn)) {
    return (
      <div className={(embedded ? 'min-h-[200px]' : 'min-h-[100dvh]') + ' grid place-items-center bg-background'}>
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  const rows = (enquiries.data?.enquiries ?? []).filter((row) => !embedded || (guestKey.length === 10 && lastTen(row.phone) === guestKey));
  const quotingReady = enquiries.data?.quotingReady ?? false;
  const list = contacts.data?.contacts ?? [];
  // The caretaker and management are listed under their own filter, never counted as guests.
  const isStaff = (c: Contact) => c.category === 'caretaker' || c.category === 'management';
  const guestCount = list.filter((c) => !isStaff(c)).length;
  const newCount = rows.filter((row) => row.status === 'new').length;
  const reachable = list.filter((c) => !c.marketingOptOut && !isStaff(c)).length;
  const categoryCounts = new Map<string, number>();
  for (const c of list) {
    const cat = c.category ?? 'general';
    categoryCounts.set(cat, (categoryCounts.get(cat) ?? 0) + 1);
  }
  // Determine category for a contact based on CRM data
  const getContactCategory = (c: Contact): string => {
    // Check for caretaker/management first (staff)
    if (c.category === 'caretaker' || c.category === 'management') return c.category;
    
    // Check for enquiries (has enquiries but no stays)
    if (c.enquiryCount > 0 && c.stays === 0) return 'enquiries';
    
    // Check for past bookings (completed stays)
    if (c.stays > 0) return 'past_guest';
    
    // Check for upcoming bookings (would need date logic)
    // For now, use a simple heuristic
    
    // Check for creator collab
    if (c.category === 'creator_collab') return 'creator_collab';
    
    // Check for quoted/hold
    if (c.category === 'quoted_hold') return 'quoted_hold';
    
    // Check for active lead
    if (c.enquiryCount > 0) return 'active_lead';
    
    // Check for cancelled only
    if (c.category === 'cancelled_only') return 'cancelled_only';
    
    // Check for caretaker/management
    if (c.category === 'caretaker') return 'caretaker';
    if (c.category === 'management') return 'management';
    
    return 'general';
  };

  const searchNeedle = contactSearch.trim().toLowerCase();
  const filteredContacts = list.filter((c) => {
    const cat = getContactCategory(c);
    if (contactFilter !== 'all' && cat !== contactFilter) return false;
    if (!searchNeedle) return true;
    const hay = [
      c.name,
      c.phone,
      c.email,
      c.city,
      c.categoryLabel,
      c.tags,
      ...(c.crmTags ?? []),
      ...(c.sources ?? []),
      c.note,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return hay.includes(searchNeedle);
  });

  // Group filtered contacts by category for section grouping
  const groupedContacts = new Map<string, Contact[]>();
  for (const c of filteredContacts) {
    const cat = getContactCategory(c);
    const group = groupedContacts.get(cat) ?? [];
    group.push(c);
    groupedContacts.set(cat, group);
  }

  // Category order for display
  const CATEGORY_ORDER = [
    'enquiries',
    'upcoming',
    'checkin',
    'checkout',
    'past_guest',
    'quoted_hold',
    'active_lead',
    'creator_collab',
    'cancelled_only',
    'caretaker',
    'management',
    'general',
  ];

  const showEnquiries = !embedded || part === 'enquiries';
  const showStays = !embedded || part === 'stays';

  const content = (
    <>
        {!embedded && <AdminBookPay />}

        {showEnquiries && (
        <section id="enquiries" className={(embedded ? '' : 'mt-10 ') + 'scroll-mt-6'} aria-label="Enquiries">
          <Heading
            icon={<Inbox size={15} />}
            title={`Enquiries${newCount ? ` · ${newCount} new` : ''}`}
            description="Everyone who filled the form on your site, plus anyone you add by hand. These used to vanish unless the guest also clicked through to WhatsApp."
            action={
              <button
                type="button"
                onClick={() => setAddingEnquiry((value) => !value)}
                className="flex items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-[11px] font-bold uppercase tracking-[.09em] text-primary-foreground transition-transform hover:-translate-y-0.5"
                data-testid="button-add-enquiry"
              >
                <Plus size={14} /> {addingEnquiry ? 'Close' : 'Add enquiry'}
              </button>
            }
          />

          {addingEnquiry && (
            <EnquiryDetailsForm
              key={addFormKey}
              initial={EMPTY_ENQUIRY_DETAILS}
              submitLabel="Add"
              busy={createEnquiry.isPending}
              error={createEnquiry.isError ? (createEnquiry.error instanceof Error ? createEnquiry.error.message : 'Could not save this enquiry.') : null}
              onSubmit={(values) => createEnquiry.mutate(values)}
              testId="form-add-enquiry"
            />
          )}

          {addedClash && (
            <p className="mt-4 rounded-xl border border-[#A65E45]/40 bg-[#A65E45]/[.07] px-4 py-3 text-[13px] leading-6 text-[#7a3f2c]" role="status" data-testid="notice-added-clash">
              {addedClash}
            </p>
          )}

          {/* A table with its own scroll, so twenty enquiries no longer push
              the stays and contacts a mile down the page. Everything that was
              on the old card is still one click away in the row's details. */}
          <div className={TABLE_SCROLL}>
            <table className="w-full min-w-[1120px] border-collapse text-sm">
              <thead className={TABLE_HEAD}>
                <tr className="border-b border-border text-left text-[10px] uppercase tracking-[.08em] text-muted-foreground">
                  <th className="px-4 py-3 font-bold">Guest</th>
                  <th className="px-4 py-3 font-bold">Stay</th>
                  <th className="px-4 py-3 font-bold">Received</th>
                  <th className="px-4 py-3 font-bold">Price</th>
                  <th className="px-4 py-3 text-right font-bold">Actions</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const open = openEnquiry === row.id || editingEnquiry === row.id;
                  const quoted = !row.datesTaken && row.quote.ok;
                  return (
                    <Fragment key={row.id}>
                      <tr
                        id={`enquiry-${row.id}`}
                        className={`scroll-mt-16 border-b border-border align-top ${open ? 'bg-muted/40' : ''}`}
                        data-testid={`row-enquiry-${row.id}`}
                      >
                        <td className="px-4 py-3">
                          <p className="font-medium text-foreground">{row.name}</p>
                          <div className="mt-1 flex flex-wrap items-center gap-2">
                            <span className={`rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-[.07em] ${STATUS_STYLE[row.status]}`}>
                              {row.status}
                            </span>
                            <span className="font-mono-ui text-[10px] text-muted-foreground">{row.phone}</span>
                          </div>
                        </td>
                        <td className="px-4 py-3 text-xs text-muted-foreground">
                          <p className="whitespace-nowrap text-sm text-foreground">
                            {row.checkIn && row.checkOut
                              ? `${format(parseISO(row.checkIn), 'd MMM')} → ${format(parseISO(row.checkOut), 'd MMM yyyy')}`
                              : 'No dates given'}
                          </p>
                          {row.adults !== null && (
                            <p className="mt-1">
                              {row.adults} adult{row.adults === 1 ? '' : 's'}
                              {row.children ? `, ${row.children} children` : ''}
                              {row.pets ? `, ${row.pets} pets` : ''}
                            </p>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-xs text-muted-foreground">
                          {format(parseISO(row.createdAt), 'd MMM, h:mm a')}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          {row.datesTaken ? (
                            <span className="rounded-full border border-[#A65E45]/40 bg-[#A65E45]/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-[.07em] text-[#A65E45]" data-testid={`badge-dates-taken-${row.id}`}>
                              Dates taken
                            </span>
                          ) : row.quote.ok ? (
                            <>
                              <p className="font-bold text-primary">{formatRupees(row.quote.totalPaise)}</p>
                              <p className="mt-0.5 text-[11px] text-muted-foreground">
                                {formatRupees(row.quote.advancePaise)} advance · {row.quote.nights}N
                                {row.quote.agreed ? ' · agreed' : ''}
                              </p>
                              {row.quoteSentAt && <div className="mt-1.5"><HoldBadge hold={row.hold} /></div>}
                            </>
                          ) : (
                            <span className="text-xs text-muted-foreground" title={row.quote.reason}>No quote</span>
                          )}
                        </td>
                        <td className="w-[470px] px-4 py-3">
                          <div className="flex flex-wrap items-center justify-end gap-1.5">
                            {(row.status === 'new' || row.status === 'contacted') && (
                              <a
                                href={enquiryFollowUpUrl(row)}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={() => {
                                  // Sending the first follow-up is what "contacted" means.
                                  if (row.status === 'new') setStatus.mutate({ id: row.id, status: 'contacted' });
                                }}
                                title={
                                  row.status === 'new'
                                    ? 'Opens WhatsApp with a first reply and marks this enquiry Contacted'
                                    : 'Opens WhatsApp with a short follow-up nudge — send as often as it is worth it'
                                }
                                className={ACT_PRIMARY}
                                data-testid={`button-follow-up-${row.id}`}
                              >
                                <MessageCircle size={12} />
                                {row.datesTaken ? 'Dates taken' : row.status === 'new' ? 'Reply' : 'Follow up'}
                              </a>
                            )}

                            {quoted && !row.quoteSentAt && (
                              <button
                                type="button"
                                onClick={() => sendQuote.mutate(row.id)}
                                disabled={sendQuote.isPending || !quotingReady}
                                title={
                                  quotingReady
                                    ? undefined
                                    : 'RAJ_KUTHIR_UPI_ID and RAJ_KUTHIR_UPI_NAME are not set on the server, so there are no payment details to put in the quote.'
                                }
                                className={ACT_PRIMARY}
                                data-testid={`button-send-quote-${row.id}`}
                              >
                                {sendQuote.isPending && sendQuote.variables === row.id ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                                Send quote
                              </button>
                            )}

                            {/* A quote you can only ever send once is wrong:
                                guests lose messages and holds lapse. */}
                            {quoted && row.quoteSentAt && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => sendQuote.mutate(row.id)}
                                  disabled={sendQuote.isPending || !quotingReady}
                                  className={ACT_BTN}
                                  data-testid={`button-resend-quote-${row.id}`}
                                >
                                  {sendQuote.isPending && sendQuote.variables === row.id ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                                  Re-send
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (row.hold.state === 'paid') {
                                      setAdvancePaid.mutate({ id: row.id, paid: false });
                                      return;
                                    }
                                    // The booking records exactly this as received, so ask what actually arrived.
                                    const advance = row.quote.ok ? Math.round(row.quote.advancePaise / 100) : '';
                                    const total = row.quote.ok ? ` (the stay total is ₹${Math.round(row.quote.totalPaise / 100)})` : '';
                                    const answer = window.prompt(`Amount received from ${row.name}, in rupees${total}:`, String(advance));
                                    if (answer === null) return;
                                    const amountRupees = Number(answer.replace(/[₹,\s]/g, ''));
                                    if (!Number.isFinite(amountRupees) || amountRupees <= 0) {
                                      window.alert('Enter the amount in rupees, like 3036.');
                                      return;
                                    }
                                    setAdvancePaid.mutate({ id: row.id, paid: true, amountRupees });
                                  }}
                                  disabled={setAdvancePaid.isPending}
                                  className={row.hold.state === 'paid' ? ACT_BTN : ACT_PRIMARY}
                                  data-testid={`button-advance-${row.id}`}
                                >
                                  {setAdvancePaid.isPending && setAdvancePaid.variables?.id === row.id && <Loader2 size={12} className="animate-spin" />}
                                  {row.hold.state === 'paid' ? 'Not received' : 'Advance received'}
                                </button>
                                {/* Creating the booking issues the RK- reference,
                                    the arrival pack and guest verification. */}
                                {row.convertedBookingId ? (
                                  <span className="inline-flex items-center gap-1 rounded-lg border border-[#7A8065]/40 bg-[#7A8065]/10 px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-[.07em] text-[#4b5340]" data-testid={`label-converted-${row.id}`}>
                                    <Check size={12} /> Booked
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => convertEnquiry.mutate(row.id)}
                                    disabled={convertEnquiry.isPending}
                                    title={
                                      row.hold.state === 'paid'
                                        ? 'Create the booking, issue the reference and open the calendar entry'
                                        : 'Mark the advance received first — an unpaid enquiry stays an enquiry and its dates are released when the hold ends'
                                    }
                                    className={ACT_BTN}
                                    data-testid={`button-convert-${row.id}`}
                                  >
                                    {convertEnquiry.isPending && convertEnquiry.variables === row.id ? <Loader2 size={12} className="animate-spin" /> : <CalendarPlus size={12} />}
                                    Book
                                  </button>
                                )}
                              </>
                            )}

                            <a href={`tel:${row.phone}`} className={ICON_BTN} aria-label={`Call ${row.name}`} title="Call">
                              <Phone size={13} />
                            </a>
                            <a href={waLink(row.phone, row.name)} target="_blank" rel="noreferrer" className={ICON_BTN} aria-label={`WhatsApp ${row.name}`} title="WhatsApp">
                              <MessageCircle size={13} />
                            </a>
                            <button
                              type="button"
                              onClick={() => setEditingEnquiry(editingEnquiry === row.id ? null : row.id)}
                              className={ICON_BTN}
                              aria-label={`Edit details and price for ${row.name}`}
                              aria-pressed={editingEnquiry === row.id}
                              title="Edit details & price"
                              data-testid={`button-edit-enquiry-${row.id}`}
                            >
                              <Pencil size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                if (open) { setOpenEnquiry(null); setEditingEnquiry(null); } else setOpenEnquiry(row.id);
                              }}
                              className={ICON_BTN}
                              aria-expanded={open}
                              aria-label={`${open ? 'Hide' : 'Show'} details for ${row.name}`}
                              title={open ? 'Hide details' : 'Details, notes & status'}
                              data-testid={`button-details-enquiry-${row.id}`}
                            >
                              <ChevronDown size={14} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
                            </button>
                            <button
                              type="button"
                              onClick={() => removeEnquiry.mutate(row.id)}
                              className={`${ICON_BTN} text-muted-foreground hover:border-[#A65E45] hover:text-[#A65E45]`}
                              aria-label={`Delete enquiry from ${row.name}`}
                              title="Delete"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>

                          {sendQuote.isError && sendQuote.variables === row.id && (
                            <p className="mt-2 text-right text-xs text-[#A65E45]" role="alert">
                              {sendQuote.error instanceof Error ? sendQuote.error.message : 'The quote could not be sent.'}
                            </p>
                          )}
                          {/* A refused conversion is usually a clash with dates
                              taken since; the owner decides, so it is shown. */}
                          {convertEnquiry.isError && convertEnquiry.variables === row.id && (
                            <p className="mt-2 text-right text-xs text-[#A65E45]" role="alert">
                              {convertEnquiry.error instanceof Error ? convertEnquiry.error.message : 'The booking could not be created.'}
                            </p>
                          )}
                          {convertEnquiry.isSuccess && convertEnquiry.variables === row.id && convertEnquiry.data?.booking && (
                            <p className="mt-2 text-right text-xs text-muted-foreground">
                              Booking created
                              {convertEnquiry.data.booking.reference ? ` · ${convertEnquiry.data.booking.reference}` : ''}
                              {convertEnquiry.data.booking.status === 'pending' ? ' · pending, so it is not holding the dates yet' : ''}
                              . It is now in Guest check-in readiness below.
                            </p>
                          )}
                          {/* Opening WhatsApp is not the same as delivering a
                              message; the dates are held on that assumption. */}
                          {sendQuote.isSuccess && sendQuote.variables === row.id && sendQuote.data?.delivery === 'manual_whatsapp' && !sendQuote.data?.opened && (
                            <p className="mt-2 text-right text-xs text-[#A65E45]" role="alert">
                              Your browser blocked the WhatsApp window, so nothing was sent.{' '}
                              {sendQuote.data?.whatsappUrl && (
                                <a href={sendQuote.data.whatsappUrl} target="_blank" rel="noreferrer" className="font-bold underline decoration-accent underline-offset-2 hover:text-primary" data-testid={`link-quote-whatsapp-${row.id}`}>
                                  Open WhatsApp with the quote
                                </a>
                              )}
                            </p>
                          )}
                          {sendQuote.isSuccess && sendQuote.variables === row.id && sendQuote.data?.delivery === 'manual_whatsapp' && sendQuote.data?.opened && (
                            <div className="mt-2 flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground">
                              <span>WhatsApp opened. Dates are not held until you confirm sending.</span>
                              <button
                                type="button"
                                onClick={() => confirmManualQuoteSend.mutate(row.id)}
                                disabled={confirmManualQuoteSend.isPending}
                                className="rounded-full bg-primary px-3 py-1.5 font-semibold text-primary-foreground disabled:opacity-40"
                                data-testid={`button-confirm-quote-send-${row.id}`}
                              >
                                I sent the quote
                              </button>
                              <button
                                type="button"
                                onClick={() => withdrawQuote.mutate(row.id)}
                                disabled={withdrawQuote.isPending}
                                className="underline decoration-accent underline-offset-2 hover:text-primary disabled:opacity-40"
                                data-testid={`button-withdraw-quote-${row.id}`}
                              >
                                I didn&rsquo;t send it
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>

                      {open && (
                        <tr className="border-b border-border bg-muted/40" data-testid={`details-enquiry-${row.id}`}>
                          <td colSpan={5} className="px-4 pb-5 pt-1">
                            {row.requests && <p className="max-w-[720px] text-sm leading-6 text-foreground">“{row.requests}”</p>}
                            {row.childrenAges && <p className="mt-1 text-xs text-muted-foreground">Children's ages: {row.childrenAges}</p>}
                            {row.ownerNote && <p className="mt-1 max-w-[720px] text-xs italic text-muted-foreground">Note: {row.ownerNote}</p>}
                            {row.quote.ok && row.quote.agreed && row.quote.priceNote && (
                              <p className="mt-1 whitespace-pre-line text-xs text-muted-foreground">{row.quote.priceNote}</p>
                            )}
                            {!row.datesTaken && !row.quote.ok && (
                              <p className="mt-1 text-xs text-muted-foreground">No quote — {row.quote.reason}</p>
                            )}

                            {row.datesTaken && (
                              <div className="mt-2 rounded-xl border border-[#A65E45]/40 bg-[#A65E45]/[.07] px-4 py-3 text-[13px] leading-6 text-[#7a3f2c]" role="status" data-testid={`notice-dates-taken-${row.id}`}>
                                <p className="font-semibold">
                                  These dates are already taken ({row.datesTaken.label}, {format(parseISO(row.datesTaken.startDate), 'd MMM')} → {format(parseISO(row.datesTaken.endDate), 'd MMM yyyy')}).
                                </p>
                                <p className="mt-1">
                                  No quote or booking is offered for them. If this is the guest who already booked, mark it Converted. Otherwise, offer other dates or mark it Closed.
                                </p>
                              </div>
                            )}

                            {editingEnquiry === row.id && (
                              <EnquiryDetailsForm
                                initial={detailsFrom(row)}
                                submitLabel="Save"
                                busy={editEnquiry.isPending}
                                error={editEnquiry.isError ? (editEnquiry.error instanceof Error ? editEnquiry.error.message : 'Could not save the changes.') : null}
                                onSubmit={(values) => editEnquiry.mutate({ id: row.id, values })}
                                testId={`form-edit-enquiry-${row.id}`}
                              />
                            )}

                            {/* Any enquiry not yet booked can be booked with the
                                owner's own details: dates, party, price, advance. */}
                            {!row.convertedBookingId && !row.datesTaken && (
                              <EnquiryBookForm
                                row={row}
                                onBooked={() => {
                                  refresh();
                                  queryClient.invalidateQueries({ queryKey: GUEST_STAYS_KEY });
                                }}
                              />
                            )}

                            <div className="mt-3 flex flex-wrap items-center gap-1.5">
                              <span className="mr-1 text-[10px] font-bold uppercase tracking-[.07em] text-muted-foreground">Status</span>
                              {STATUSES.map((status) => (
                                <button
                                  key={status}
                                  type="button"
                                  onClick={() => setStatus.mutate({ id: row.id, status })}
                                  disabled={row.status === status}
                                  className={`rounded-full border px-3 py-1 text-[10px] font-bold uppercase tracking-[.07em] transition-colors ${row.status === status ? 'cursor-default border-primary bg-primary text-primary-foreground' : 'border-border text-muted-foreground hover:border-primary hover:text-primary'}`}
                                  data-testid={`button-enquiry-${status}-${row.id}`}
                                >
                                  {status}
                                </button>
                              ))}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            {enquiries.isLoading && <p className="p-5 text-sm text-muted-foreground">Loading…</p>}
            {!enquiries.isLoading && rows.length === 0 && (
              <p className="p-5 text-sm text-muted-foreground">
                No enquiries yet. They'll appear here the moment someone uses the form.
              </p>
            )}
          </div>
        </section>

        )}

        {showStays && (
        <section id="stays" className={(embedded ? '' : 'mt-10 ') + 'scroll-mt-6'} aria-label="Upcoming guest stays">
          <Heading
            icon={<Users size={15} />}
            title="Guest check-in readiness"
            description="Pre-arrival verification, document status, guest confirmation and management handoff. Management messages never contain pricing or payment information."
          />
          {whatsappMode === 'api' && !whatsappApiEnabled && (
            <p className="mt-3 rounded-lg border border-[#A65E45]/40 bg-[#A65E45]/10 px-3 py-2 text-xs text-[#A65E45]" data-testid="whatsapp-api-not-ready">
              {whatsappDecision.blockedReason} The WhatsApp buttons below will report this instead of sending.
            </p>
          )}
          <div className={TABLE_SCROLL}>
            <table className="w-full min-w-[1180px] border-collapse text-sm">
              <thead className={TABLE_HEAD}>
                <tr className="border-b border-border text-left text-[10px] uppercase tracking-[.08em] text-muted-foreground">
                  {STAY_COLUMNS.map((column) => (
                    <SortableHeader key={column.key} label={column.label} active={stayOrder.key === column.key} dir={stayOrder.dir} onSort={() => sortBy(column.key)} testId={`sort-stays-${column.key}`} />
                  ))}
                  <th className="px-5 py-3 font-bold text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {sortedStays.map((stay) => {
                  const verified = stay.onboardingStatus === 'verified';
                  const submitted = stay.onboardingStatus === 'submitted';
                  const deadline = stay.verificationDeadline ? new Date(stay.verificationDeadline) : null;
                  const deadlinePassed = Boolean(deadline && deadline.getTime() <= Date.now() && !verified);
                  const filed =
                    stay.documents.verified +
                    stay.documents.submitted +
                    stay.documents.rejected +
                    stay.documents.pending;
                  const isOpen = openDocuments === stay.bookingId;
                  // Once the papers are in and nothing is rejected, the guest
                  // has done their part: the next message is about arriving,
                  // not about documents.
                  const readyForCheckin = verified && stay.documents.rejected === 0;
                  return (
                    <Fragment key={stay.bookingId}>
                    <tr id={`stay-${stay.bookingId}`} className="border-b border-border last:border-0" data-testid={`row-guest-stay-${stay.bookingId}`}>
                      <td className="px-5 py-4">
                        <p className="font-medium text-foreground">{stay.guestName ?? 'Unnamed guest'}</p>
                        <p className="mt-1 font-mono-ui text-[10px] text-muted-foreground">{stay.reference ?? 'No Raj Kuthir reference'}</p>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          {stay.guestPhone ? (
                            <span className="font-mono-ui text-[10px] text-muted-foreground">{stay.guestPhone}</span>
                          ) : (
                            <span className="rounded-full border border-[#A65E45]/40 bg-[#A65E45]/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-[.07em] text-[#A65E45]" data-testid={`badge-no-phone-${stay.bookingId}`}>No phone</span>
                          )}
                          <button
                            type="button"
                            onClick={() => (editingStay === stay.bookingId ? setEditingStay(null) : startEditing(stay))}
                            className="text-[10px] font-bold uppercase tracking-[.07em] text-primary underline decoration-accent underline-offset-2"
                            data-testid={`button-edit-guest-${stay.bookingId}`}
                          >
                            {editingStay === stay.bookingId ? 'Close' : 'Edit details'}
                          </button>
                        </div>
                        <StayInvoice bookingId={stay.bookingId} status={invoices.data?.invoices[stay.bookingId]} />
                      </td>
                      <td className="px-5 py-4 text-xs text-muted-foreground">
                        <p className="text-sm text-foreground">
                          {format(parseISO(stay.checkIn), 'd MMM')} → {format(parseISO(stay.checkOut), 'd MMM yyyy')}
                        </p>
                        <p className="mt-1">
                          {stay.guests ?? '—'} guests{stay.pets ? ` · ${stay.pets} pet${stay.pets === 1 ? '' : 's'}` : ''}
                        </p>
                        {stay.status === 'cancelled' && (
                          <span className="mt-1 inline-block rounded-full bg-muted px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-muted-foreground">Cancelled</span>
                        )}
                      </td>
                      <td className="px-5 py-4 text-xs text-muted-foreground">
                        <p className="text-foreground">{format(parseISO(stay.createdAt), 'd MMM yyyy')}</p>
                        <p className="mt-1">{SOURCE_LABELS[stay.source] ?? stay.source}</p>
                      </td>
                      <td className="px-5 py-4">
                        <span className={`rounded-full border px-2.5 py-1 text-[10px] font-bold uppercase tracking-[.07em] ${verified ? 'border-[#7A8065]/40 bg-[#7A8065]/10 text-[#4b5340]' : deadlinePassed ? 'border-[#A65E45]/40 bg-[#A65E45]/10 text-[#A65E45]' : submitted ? 'border-[#d8a24a]/40 bg-[#d8a24a]/10 text-[#8a6320]' : 'border-border text-muted-foreground'}`}>
                          {verified ? 'Verified' : deadlinePassed ? 'Deadline passed' : submitted ? 'Awaiting verification' : 'Not submitted'}
                        </span>
                        {deadline && !verified && (
                          <p className="mt-2 text-[10px] text-muted-foreground">Deadline {format(deadline, 'd MMM, h:mm a')}</p>
                        )}
                      </td>
                      <td className="px-5 py-4 text-xs text-muted-foreground">
                        <p>{stay.documents.verified} verified · {stay.documents.submitted} submitted · {stay.documents.rejected} rejected</p>
                        {stay.guestsListed != null && stay.guests != null && stay.guestsListed !== stay.guests && (
                          <p className={stay.guestsListed > stay.guests ? 'font-semibold text-[#A65E45]' : ''}>{stay.guestsListed} guest IDs for {stay.guests} booked{stay.guestsListed > stay.guests ? ' · extra guest charge due' : ''}</p>
                        )}
                        {filed > 0 && (
                          <button
                            type="button"
                            onClick={() => setOpenDocuments(isOpen ? null : stay.bookingId)}
                            className="mt-2 flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-[.07em] text-primary transition-colors hover:border-primary"
                            aria-expanded={isOpen}
                            data-testid={`button-view-documents-${stay.bookingId}`}
                          >
                            <FileText size={12} /> {isOpen ? 'Hide' : 'View'} {filed} file{filed === 1 ? '' : 's'}
                          </button>
                        )}
                      </td>
                      <td className="px-5 py-4 text-right">
                        <div className="flex justify-end gap-2">
                          {submitted && !verified && (
                            <button type="button" onClick={() => verifyDocuments.mutate({ bookingId: stay.bookingId, verified: true })} className="rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary hover:border-primary">Verify</button>
                          )}
                          {readyForCheckin ? (
                            <button type="button" onClick={() => sendCheckinWhatsApp(stay)} disabled={!stay.guestPhone} title="Verification is complete — sends the check-in details" className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary-foreground disabled:opacity-40" data-testid={`button-whatsapp-guest-${stay.bookingId}`}>
                              <MessageCircle size={12} /> Check-in WhatsApp
                            </button>
                          ) : (
                            <div className="flex items-center gap-2">
                              <label className="flex items-center gap-1.5 text-[10px] text-muted-foreground hover:text-foreground cursor-pointer" title="Generate a brand-new verification link instead of reusing the current one">
                                <input type="checkbox" checked={freshFor[stay.bookingId] === true} onChange={(e) => setFreshFor((prev) => ({ ...prev, [stay.bookingId]: e.target.checked }))} data-testid={`checkbox-fresh-link-${stay.bookingId}`} className="h-3 w-3 rounded border-border text-primary focus:ring-primary" />
                                Fresh link
                              </label>
                              <button type="button" onClick={() => createOnboarding.mutate({ stay, forceFresh: freshFor[stay.bookingId] === true })} disabled={createOnboarding.isPending || !stay.guestPhone} title="Sends the document verification link" className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary-foreground disabled:opacity-40" data-testid={`button-whatsapp-guest-${stay.bookingId}`}>
                                {createOnboarding.isPending ? <Loader2 size={12} className="animate-spin" /> : <MessageCircle size={12} />} Verification WhatsApp
                              </button>
                            </div>
                          )}
                          {stay.documents.verified > 0 && stay.documents.verified === filed && (
                            <button type="button" onClick={() => downloadManagementPack(stay).catch((e) => window.alert(e instanceof Error ? e.message : 'Could not create the guest ID PDF.'))} disabled={downloadingPack === stay.bookingId} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary hover:border-primary disabled:opacity-40" data-testid={`button-download-management-pack-${stay.bookingId}`}>
                              {downloadingPack === stay.bookingId ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />} Download ID PDF
                            </button>
                          )}
                          <button type="button" onClick={() => openManagementWhatsApp(stay).catch((e) => window.alert(e instanceof Error ? e.message : 'Could not send management ID PDF.'))} disabled={sendingManagementPack === stay.bookingId || prepareManagement.isPending} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary hover:border-primary disabled:opacity-40" data-testid={`button-whatsapp-management-${stay.bookingId}`}>
                            {sendingManagementPack === stay.bookingId ? <Loader2 size={12} className="animate-spin" /> : <MessageCircle size={12} />} Send ID PDF
                          </button>
                          <button type="button" onClick={() => openManagementEmail(stay).catch((e) => window.alert(e instanceof Error ? e.message : 'Could not prepare management email.'))} disabled={prepareManagement.isPending} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary hover:border-primary disabled:opacity-40" data-testid={`button-email-management-${stay.bookingId}`}>
                            <Send size={12} /> Mgmt Email
                          </button>
                          <button type="button" onClick={() => openManagementBoth(stay).catch((e) => window.alert(e instanceof Error ? e.message : 'Could not prepare management message.'))} disabled={prepareManagement.isPending} className="rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary hover:border-primary disabled:opacity-40" data-testid={`button-both-management-${stay.bookingId}`}>
                            Both
                          </button>
                          <button type="button" onClick={() => setManualUploadOpen(manualUploadOpen === stay.bookingId ? null : stay.bookingId)} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary hover:border-primary" data-testid={`button-manual-upload-${stay.bookingId}`} aria-expanded={manualUploadOpen === stay.bookingId} title="Upload ID documents on behalf of the guest">
                            <Upload size={12} /> Upload ID
                          </button>
                          {(stay.depositStatus === 'pending' || stay.depositStatus === 'none' || !stay.depositStatus) && stay.status !== 'cancelled' && (
                            <button
                              type="button"
                              onClick={() => {
                                const upiRef = window.prompt('Deposit paid outside the deposit page. Enter the UPI reference, or the Razorpay payment id (pay_…) if it came by a Razorpay link or QR:');
                                if (upiRef !== null) {
                                  markDepositPaidViaUpi.mutate({ bookingId: stay.bookingId, upiRef: upiRef.trim() || undefined });
                                }
                              }}
                              className="flex items-center gap-1.5 rounded-lg border border-emerald/40 bg-emerald/10 px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-emerald hover:border-emerald"
                              data-testid={`button-mark-deposit-upi-${stay.bookingId}`}
                              title="Record a ₹2,500 deposit paid by UPI to you or by a Razorpay link or QR"
                            >
                              <CreditCard size={12} /> Deposit paid
                            </button>
                          )}
                          {(stay.depositStatus === 'pending' || stay.depositStatus === 'none' || !stay.depositStatus) && stay.status !== 'cancelled' && (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  if (window.confirm('Guest arrived? This sends the ₹2,500 deposit link to their WhatsApp now.')) guestArrived.mutate(stay.bookingId);
                                }}
                                disabled={guestArrived.isPending}
                                className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary hover:border-primary disabled:opacity-40"
                                data-testid={`button-guest-arrived-${stay.bookingId}`}
                                title="Send the Pay deposit message now, instead of at 12 noon"
                              >
                                <Send size={12} /> Guest arrived
                              </button>
                              <a
                                href="/api/arrive/qr.svg"
                                target="_blank"
                                rel="noopener noreferrer"
                                className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary hover:border-primary"
                                title="The QR to print for the villa: guests scan it on arrival to get their deposit link"
                              >
                                Arrival QR
                              </a>
                            </>
                          )}
                          {stay.depositStatus === 'paid' && (
                            <button
                              type="button"
                              onClick={() => {
                                if (!window.confirm(`Refund ${stay.guestName ?? 'the guest'}'s ₹2,500 deposit? Only after the 11 am check-out and once the caretaker has checked the villa.`)) return;
                                const deduct = window.prompt('Deduction for damages, in rupees, at the house-rules amounts (0 for none):', '0');
                                if (deduct === null) return;
                                const deductRupees = Number(deduct.replace(/[₹,\s]/g, '') || 0);
                                const deductReason = deductRupees > 0 ? window.prompt('What is the deduction for?') ?? '' : '';
                                if (deductRupees > 0 && !deductReason.trim()) return;
                                const upiRef = window.prompt('If the guest paid by UPI to you, pay it back by UPI and enter that UPI reference. Leave empty if they paid online (Razorpay refunds it).') ?? '';
                                refundDeposit.mutate({ bookingId: stay.bookingId, deductRupees, deductReason, upiRef: upiRef.trim() || undefined });
                              }}
                              disabled={refundDeposit.isPending}
                              className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary hover:border-primary disabled:opacity-40"
                              data-testid={`button-refund-deposit-${stay.bookingId}`}
                              title="Refund the deposit after check-out and the caretaker's check"
                            >
                              <CreditCard size={12} /> Refund deposit
                            </button>
                          )}
                          {canAskForReview(stay) && (
                            <a
                              href={reviewRequestUrl(stay)}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-disabled={!stay.guestPhone}
                              onClick={(e) => { if (!stay.guestPhone) e.preventDefault(); }}
                              className={`flex items-center gap-1.5 rounded-lg border border-accent/60 px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary hover:border-primary ${stay.guestPhone ? '' : 'pointer-events-none opacity-40'}`}
                              data-testid={`button-review-request-${stay.bookingId}`}
                            >
                              <Star size={12} /> Ask for review
                            </a>
                          )}
                        </div>
                        {createOnboarding.isError && createOnboarding.variables?.stay?.bookingId === stay.bookingId && <p className="mt-2 text-xs text-[#A65E45]">{createOnboarding.error instanceof Error ? createOnboarding.error.message : 'Could not prepare WhatsApp.'}</p>}
                        {attachHint === stay.bookingId && (
                          <p className="mt-2 text-xs text-muted-foreground" role="status" data-testid={`text-attach-hint-${stay.bookingId}`}>
                            House rules PDF downloaded — attach it in the WhatsApp chat with the 📎 before sending.
                          </p>
                        )}
                      </td>
                    </tr>

                    {/* The documents themselves, opened in place rather than
                        behind a management link. Each file is fetched from an
                        admin-only route with the session cookie and shown in a
                        new tab; nothing is written to disk and nothing is
                        cached. */}
                    {editingStay === stay.bookingId && (
                      <tr className="border-b border-border bg-background/60" data-testid={`row-edit-guest-${stay.bookingId}`}>
                        <td colSpan={STAY_COLUMNS.length + 1} className="px-5 py-5">
                          <form
                            onSubmit={(event) => {
                              event.preventDefault();
                              saveDetails.mutate(stay.bookingId);
                            }}
                            className="grid gap-3 sm:grid-cols-4 sm:items-end"
                          >
                            <label className="block">
                              <span className="mb-1 block text-[10px] font-bold uppercase tracking-[.08em] text-muted-foreground">Guest name</span>
                              <input id={`edit-name-${stay.bookingId}`} value={details.guestName} maxLength={200} onChange={(e) => setDetails({ ...details, guestName: e.target.value })} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary" data-testid={`input-edit-name-${stay.bookingId}`} />
                            </label>
                            <label className="block">
                              <span className="mb-1 block text-[10px] font-bold uppercase tracking-[.08em] text-muted-foreground">Mobile (with country code)</span>
                              <input id={`edit-phone-${stay.bookingId}`} type="tel" inputMode="tel" value={details.guestPhone} maxLength={20} pattern="\+?[0-9 \-]{10,20}" title="10–15 digits, e.g. +91 98765 43210" placeholder="+91 98765 43210" onChange={(e) => setDetails({ ...details, guestPhone: e.target.value })} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary" data-testid={`input-edit-phone-${stay.bookingId}`} />
                            </label>
                            <label className="block">
                              <span className="mb-1 block text-[10px] font-bold uppercase tracking-[.08em] text-muted-foreground">Guests</span>
                              <input id={`edit-guests-${stay.bookingId}`} type="number" min={0} max={100} value={details.guests} onChange={(e) => setDetails({ ...details, guests: e.target.value })} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary" data-testid={`input-edit-guests-${stay.bookingId}`} />
                            </label>
                            <label className="block">
                              <span className="mb-1 block text-[10px] font-bold uppercase tracking-[.08em] text-muted-foreground">Pets</span>
                              <input id={`edit-pets-${stay.bookingId}`} type="number" min={0} max={100} value={details.pets} onChange={(e) => setDetails({ ...details, pets: e.target.value })} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary" data-testid={`input-edit-pets-${stay.bookingId}`} />
                            </label>
                            <label className="block">
                              <span className="mb-1 block text-[10px] font-bold uppercase tracking-[.08em] text-muted-foreground">Check-in</span>
                              <input id={`edit-checkin-${stay.bookingId}`} type="date" required value={details.checkIn} onChange={(e) => setDetails({ ...details, checkIn: e.target.value })} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary" />
                            </label>
                            <label className="block">
                              <span className="mb-1 block text-[10px] font-bold uppercase tracking-[.08em] text-muted-foreground">Check-out (day they leave)</span>
                              <input id={`edit-checkout-${stay.bookingId}`} type="date" required value={details.checkOut} onChange={(e) => setDetails({ ...details, checkOut: e.target.value })} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary" />
                            </label>
                            <label className="block">
                              <span className="mb-1 block text-[10px] font-bold uppercase tracking-[.08em] text-muted-foreground">Total (₹)</span>
                              <input id={`edit-gross-${stay.bookingId}`} type="number" min={0} value={details.gross} onChange={(e) => setDetails({ ...details, gross: e.target.value })} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary" />
                            </label>
                            <label className="block">
                              <span className="mb-1 block text-[10px] font-bold uppercase tracking-[.08em] text-muted-foreground">Received (₹)</span>
                              <input id={`edit-received-${stay.bookingId}`} type="number" min={0} value={details.received} onChange={(e) => setDetails({ ...details, received: e.target.value })} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary" />
                            </label>
                            {stay.source !== 'direct' && stay.source !== 'manual' && (
                              <p className="text-[11px] text-[#8a6320] sm:col-span-2">
                                Changing dates here updates your records and your own calendar only — change them on the channel too.
                              </p>
                            )}
                            {(stay.source === 'bookingCom' || stay.source === 'airbnb' || stay.source === 'makeMyTrip') && (
                              <p className="text-[11px] leading-5 text-muted-foreground sm:col-span-4" data-testid={`hint-ota-extra-${stay.bookingId}`}>
                                This is a channel booking. To charge an extra guest, pet or night directly, use Change a stay (on the Front desk's Stays tab or the Calendar page), then Ask to pay on WhatsApp. Edit details only corrects the booking and charges nothing.
                              </p>
                            )}
                            <button type="submit" disabled={saveDetails.isPending} className="flex items-center justify-center gap-1.5 rounded-lg bg-primary px-4 py-2.5 text-[10px] font-bold uppercase tracking-[.07em] text-primary-foreground disabled:opacity-40" data-testid={`button-save-guest-${stay.bookingId}`}>
                              {saveDetails.isPending ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />} Save
                            </button>
                          </form>
                          {saveDetails.isError && (
                            <p className="mt-2 text-xs text-[#A65E45]" role="alert">
                              {saveDetails.error instanceof Error ? saveDetails.error.message : 'Could not save the guest details.'}
                            </p>
                          )}
                          <p className="mt-2 text-[11px] text-muted-foreground">
                            Changes the booking record. Dates, status and amounts are edited on the Earnings page.
                          </p>
                          {stay.status !== 'cancelled' && (
                            <div className="mt-5 border-t border-border pt-4" data-testid={`cancel-stay-${stay.bookingId}`}>
                              {cancelling?.id !== stay.bookingId ? (
                                <button type="button" onClick={() => setCancelling({ id: stay.bookingId, kept: '0', note: '' })} className="text-[11px] font-bold uppercase tracking-[.07em] text-[#A65E45] underline underline-offset-2" data-testid={`button-cancel-stay-${stay.bookingId}`}>
                                  Cancel this booking
                                </button>
                              ) : (
                                <form
                                  onSubmit={(event) => {
                                    event.preventDefault();
                                    cancelStay.mutate(cancelling);
                                  }}
                                  className="grid gap-3 rounded-xl border border-[#A65E45]/40 bg-[#A65E45]/5 p-4 sm:grid-cols-[160px_1fr_auto_auto] sm:items-end"
                                >
                                  <p className="text-sm text-primary sm:col-span-4">
                                    Cancel {stay.guestName ?? 'this booking'}, {stay.checkIn} to {stay.checkOut}? The nights open again on every channel at the next sync.
                                    {stay.source !== 'direct' && stay.source !== 'manual' && ' Cancel it on the channel too.'}
                                  </p>
                                  <label className="block">
                                    <span className="mb-1 block text-[10px] font-bold uppercase tracking-[.08em] text-muted-foreground">You keep (₹)</span>
                                    <input type="number" min={0} value={cancelling.kept} onChange={(e) => setCancelling({ ...cancelling, kept: e.target.value })} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary" data-testid={`input-cancel-kept-${stay.bookingId}`} />
                                  </label>
                                  <label className="block">
                                    <span className="mb-1 block text-[10px] font-bold uppercase tracking-[.08em] text-muted-foreground">What happened (refund, reason)</span>
                                    <input required minLength={3} maxLength={500} value={cancelling.note} onChange={(e) => setCancelling({ ...cancelling, note: e.target.value })} placeholder="Guest cancelled; advance refunded" className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary" data-testid={`input-cancel-note-${stay.bookingId}`} />
                                  </label>
                                  <button type="submit" disabled={cancelStay.isPending} className="flex items-center justify-center gap-1.5 rounded-lg bg-[#A65E45] px-4 py-2.5 text-[10px] font-bold uppercase tracking-[.07em] text-white disabled:opacity-40" data-testid={`button-cancel-confirm-${stay.bookingId}`}>
                                    {cancelStay.isPending && <Loader2 size={12} className="animate-spin" />} Yes, cancel
                                  </button>
                                  <button type="button" onClick={() => setCancelling(null)} disabled={cancelStay.isPending} className="rounded-lg border border-border px-4 py-2.5 text-[10px] font-bold uppercase tracking-[.07em] text-primary">
                                    Keep it
                                  </button>
                                  {cancelStay.isError && (
                                    <p className="text-xs text-[#A65E45] sm:col-span-4" role="alert">
                                      {cancelStay.error instanceof Error ? cancelStay.error.message : 'Could not cancel the booking.'}
                                    </p>
                                  )}
                                </form>
                              )}
                            </div>
                          )}
                          <BookingEditHistory bookingId={stay.bookingId} />
                        </td>
                      </tr>
                    )}

                    {isOpen && (
                      <tr className="border-b border-border bg-background/60" data-testid={`row-documents-${stay.bookingId}`}>
                        <td colSpan={STAY_COLUMNS.length + 1} className="px-5 py-5">
                          {documents.isLoading && <p className="text-sm text-muted-foreground">Opening documents…</p>}

                          {documents.isError && (
                            <p className="text-sm text-[#A65E45]">
                              {documents.error instanceof Error ? documents.error.message : 'Could not load the documents.'}
                            </p>
                          )}

                          {!documents.isLoading && !documents.isError && (
                            <>
                              {(documents.data?.documents ?? []).length === 0 && (
                                <p className="text-sm text-muted-foreground">Nothing filed for this stay.</p>
                              )}
                              <div className="space-y-4">
                                {groupByGuest(documents.data?.documents ?? []).map((group) => {
                                  const key = `${stay.bookingId}:${group.slot ?? 'all'}`;
                                  const first = (group.name ?? '').split(' ')[0] || `Guest ${group.slot}`;
                                  return (
                                    <div key={key} className={`rounded-xl border bg-card p-4 ${group.rejected ? 'border-[#A65E45]/50' : 'border-border'}`} data-testid={`guest-group-${stay.bookingId}-${group.slot ?? 'all'}`}>
                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                        <p className="text-sm font-semibold text-foreground">
                                          {group.slot === null ? 'Earlier upload (not grouped by guest)' : <>Guest {group.slot} · {group.name} <span className="font-normal text-muted-foreground">· {group.age === 'child' ? 'Child · ' : ''}{idTypeLabel(group.idType)}</span></>}
                                        </p>
                                        <span className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-[.07em] ${group.rejected ? 'bg-[#A65E45]/10 text-[#A65E45]' : 'bg-[#7a8065]/15 text-[#4b5340]'}`}>{group.rejected ? 'Rejected' : 'Accepted'}</span>
                                      </div>
                                      {group.rejected && group.reason && <p className="mt-1 text-xs text-[#A65E45]">Reason sent: {group.reason}</p>}
                                      <ul className="mt-3 space-y-2">
                                        {group.docs.map((doc) => (
                                          <li key={doc.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border px-3 py-2" data-testid={`document-${doc.id}`}>
                                            <div className="min-w-0">
                                              <p className="text-sm text-foreground">{doc.guest ? doc.guest.side : doc.documentType}{doc.documentNumber ? ` · ${doc.documentNumber}` : ''}</p>
                                              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                                                {doc.originalFilename ?? 'Unnamed file'}
                                                {doc.sizeBytes ? ` · ${Math.round(doc.sizeBytes / 1024)} KB` : ''}
                                                {doc.uploadedAt ? ` · ${format(parseISO(doc.uploadedAt), 'd MMM, h:mm a')}` : ''}
                                                {doc.status === 'verified' && doc.verifiedBy === VERIFIED_ON_UPLOAD ? ' · not yet opened by anyone' : ''}
                                              </p>
                                            </div>
                                            {doc.guest && (
                                              <select
                                                value=""
                                                onChange={(event) => moveDocument(stay.bookingId, doc.id, event.target.value).catch((error) => window.alert(error instanceof Error ? error.message : 'Could not move the file.'))}
                                                className="ml-auto rounded-lg border border-border bg-transparent px-2 py-2 text-xs text-primary"
                                                aria-label={`Move ${group.name}'s ${doc.guest.side} to another guest`}
                                                data-testid={`select-move-document-${doc.id}`}
                                              >
                                                <option value="">Move to…</option>
                                                {groupByGuest(documents.data?.documents ?? []).filter((g) => g.slot !== null && g.slot !== group.slot).map((g) => (
                                                  <option key={g.slot} value={String(g.slot)}>Guest {g.slot} · {g.name}</option>
                                                ))}
                                                <option value="new">Another guest…</option>
                                              </select>
                                            )}
                                            <a href={`/api/admin/guest-stays/${stay.bookingId}/documents/${doc.id}/file`} download className="flex shrink-0 items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary transition-colors hover:border-primary" data-testid={`link-open-document-${doc.id}`}>
                                              <ExternalLink size={12} /> Download
                                            </a>
                                          </li>
                                        ))}
                                      </ul>
                                      {/* The veto, one guest at a time: the other guests' IDs stay
                                          accepted, and the WhatsApp names only who must re-upload. */}
                                      {!group.rejected && (
                                        <div className="mt-3 flex flex-wrap items-end gap-3 border-t border-border pt-3">
                                          <label className="min-w-[240px] flex-1">
                                            <span className="eyebrow text-muted-foreground">{group.slot === null ? 'Why is this upload being rejected?' : `Why is ${first}'s ID being rejected?`} The guest is sent this with upload instructions.</span>
                                            <span className="mt-2 flex flex-wrap gap-1.5">
                                              {COMMON_REJECTION_REASONS.map((reason) => (
                                                <button key={reason} type="button" onClick={() => setRejectReason((current) => ({ ...current, [key]: reason }))} className={`rounded-full border px-2.5 py-1 text-[11px] transition-colors ${rejectReason[key] === reason ? 'border-primary text-primary' : 'border-border text-muted-foreground hover:border-primary'}`}>
                                                  {reason}
                                                </button>
                                              ))}
                                            </span>
                                            <input value={rejectReason[key] ?? ''} onChange={(event) => setRejectReason((current) => ({ ...current, [key]: event.target.value }))} placeholder="Pick a reason above or type one" className="mt-2 w-full border-b border-border bg-transparent px-0 py-2 text-sm text-primary outline-none placeholder:text-muted-foreground/50 focus:border-primary" data-testid={`input-reject-reason-${stay.bookingId}-${group.slot ?? 'all'}`} />
                                          </label>
                                          <button
                                            type="button"
                                            onClick={() => rejectAndResend(stay, group.slot).catch((error) => window.alert(error instanceof Error ? error.message : 'Could not reject and re-send.'))}
                                            disabled={rejectDocuments.isPending || !stay.guestPhone || (rejectReason[key] ?? '').trim().length < MIN_REJECTION_REASON}
                                            className="flex items-center gap-1.5 rounded-lg border border-[#A65E45]/40 bg-[#A65E45]/5 px-3 py-2.5 text-[10px] font-bold uppercase tracking-[.07em] text-[#A65E45] transition-colors hover:border-[#A65E45] disabled:opacity-40"
                                            data-testid={`button-reject-resend-${stay.bookingId}-${group.slot ?? 'all'}`}
                                          >
                                            {rejectDocuments.isPending ? <Loader2 size={12} className="animate-spin" /> : <XCircle size={12} />}
                                            {group.slot === null ? 'Reject & re-send link' : `Reject ${first}'s ID & send`}
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>

                              {!stay.guestPhone && (documents.data?.documents ?? []).length > 0 && (
                                <p className="mt-3 text-xs text-muted-foreground">No mobile number on this booking, so a new link cannot be sent.</p>
                              )}
                            </>
                          )}
                        </td>
                      </tr>
                    )}
                    {manualUploadOpen === stay.bookingId && (
                      <tr className="border-b border-border bg-background/60" data-testid={`row-manual-upload-${stay.bookingId}`}>
                        <td colSpan={STAY_COLUMNS.length + 1} className="px-5 py-5">
                          <div className="rounded-xl border border-border bg-card p-4">
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div>
                                <p className="text-sm font-semibold text-foreground">Upload ID documents for this stay</p>
                                <p className="mt-1 text-xs text-muted-foreground">The document is marked verified the moment it is uploaded, so the guest does not have to send it again.</p>
                              </div>
                              <button
                                type="button"
                                onClick={() => setManualUploadOpen(null)}
                                className="rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary hover:border-primary"
                                data-testid={`button-manual-upload-close-${stay.bookingId}`}
                              >
                                Close
                              </button>
                            </div>
                            {manualUpload.isSuccess && manualUpload.variables?.bookingId === stay.bookingId && manualUpload.data && (
                              <div className="mt-2 rounded-lg border border-[#7A8065]/40 bg-[#7A8065]/5 p-3" role="status" data-testid={`text-manual-upload-done-${stay.bookingId}`}>
                                <p className="text-xs font-semibold text-[#4b5340]">{manualUpload.data.uploaded} file{manualUpload.data.uploaded === 1 ? '' : 's'} filed and marked verified:</p>
                                <ul className="mt-1 space-y-0.5">
                                  {manualUpload.data.assignments.map((file) => (
                                    <li key={file.filename} className="text-[11px] text-[#4b5340]">
                                      {file.documentType} <span className="text-muted-foreground">— {file.filename}</span>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                            {manualUpload.isError && manualUpload.variables?.bookingId === stay.bookingId && (
                              <p className="mt-2 text-xs text-[#A65E45]">{manualUpload.error instanceof Error ? manualUpload.error.message : 'Could not upload the documents.'}</p>
                            )}
                            <label className="mt-3 block">
                              <span className="mb-1 block text-[11px] text-muted-foreground">
                                Pick every ID for this booking at once — front and back, for any number of guests. PDF, JPG or PNG, up to 15MB each.
                              </span>
                              <input
                                type="file"
                                multiple
                                accept="application/pdf,image/jpeg,image/png,.jpg,.jpeg,.png"
                                onChange={(e) => {
                                  const files = Array.from(e.target.files ?? []);
                                  setManualUploadForm((prev) => ({ ...prev, [stay.bookingId]: { files } }));
                                }}
                                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary file:mr-4 file:rounded file:border-border file:bg-background/50 file:text-[10px] file:font-medium file:text-muted-foreground"
                                data-testid={`input-manual-files-${stay.bookingId}`}
                              />
                            </label>
                            {(manualUploadForm[stay.bookingId]?.files.length ?? 0) > 0 && (
                              <ul className="mt-2 space-y-0.5">
                                {(manualUploadForm[stay.bookingId]?.files ?? []).map((file) => (
                                  <li key={file.name} className="text-[11px] text-muted-foreground">
                                    {file.name} · {Math.max(1, Math.round(file.size / 1024))} KB
                                  </li>
                                ))}
                              </ul>
                            )}
                            <p className="mt-2 text-[11px] text-muted-foreground">
                              We sort them for you: a name in the filename (<span className="font-mono-ui">riya-front.jpg</span>) and the word “back” are used first; otherwise files are paired front and back in the order you pick them. Check the list after upload.
                            </p>
                            <button
                              type="button"
                              onClick={() => manualUpload.mutate({ bookingId: stay.bookingId, files: manualUploadForm[stay.bookingId]?.files ?? [] })}
                              disabled={manualUpload.isPending || !(manualUploadForm[stay.bookingId]?.files.length)}
                              className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-2.5 text-xs font-bold uppercase tracking-[.07em] text-primary-foreground disabled:opacity-40"
                              data-testid={`button-manual-upload-send-${stay.bookingId}`}
                            >
                              {manualUpload.isPending ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
                              {manualUpload.isPending
                                ? 'Uploading…'
                                : `Upload ${manualUploadForm[stay.bookingId]?.files.length ?? 0} file${(manualUploadForm[stay.bookingId]?.files.length ?? 0) === 1 ? '' : 's'} and auto-sort`}
                            </button>
                          </div>
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            {guestStays.isLoading && <p className="p-5 text-sm text-muted-foreground">Loading guest stays…</p>}
            {/* An empty list and a failed request are different things. This
                panel used to render "No bookings yet." for both, which is how a
                500 from /api/admin/guest-stays looked exactly like a quiet
                Tuesday. Say which one it is. */}
            {!guestStays.isLoading && guestStays.isError && (
              <div className="p-5">
                <p className="text-sm font-semibold text-[#A65E45]">Could not load guest stays.</p>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  {guestStays.error instanceof Error ? guestStays.error.message : 'The server did not answer.'}
                </p>
                <p className="mt-2 text-xs leading-5 text-muted-foreground">
                  This is not the same as having no bookings — the readiness list is
                  unavailable, so the WhatsApp actions below cannot attach a verification link.
                </p>
                <button
                  type="button"
                  onClick={() => void guestStays.refetch()}
                  className="mt-3 rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-[.07em] text-primary hover:border-primary"
                  data-testid="button-retry-guest-stays"
                >
                  Try again
                </button>
              </div>
            )}
            {!guestStays.isLoading && !guestStays.isError && (guestStays.data?.stays ?? []).length === 0 && <p className="p-5 text-sm text-muted-foreground">No bookings yet.</p>}
          </div>
        </section>

        )}

        {!embedded && (
        <section className="mt-10 pb-6" aria-label="Guest contacts">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <Heading
              icon={<Users size={15} />}
              title={`Guest CRM · ${guestCount} guests · ${reachable} agreed to offers`}
              description="Categorized automatically across bookings, enquiries, KYC IDs, deposits, reviews, WhatsApp, and Instagram."
            />
            <button
              type="button"
              onClick={() => {
                setScrapeStatus(null);
                scrapeCrm.mutate();
              }}
              disabled={scrapeCrm.isPending}
              className={ACT_PRIMARY}
              data-testid="button-scrape-crm"
            >
              <RefreshCw size={13} className={scrapeCrm.isPending ? 'animate-spin' : ''} />
              {scrapeCrm.isPending ? 'Scraping DB…' : 'Scrape & Sync DB'}
            </button>
          </div>

          {scrapeStatus && (
            <div className="mt-3 rounded-xl border border-primary/30 bg-primary/5 px-4 py-2.5 text-xs text-primary">
              {scrapeStatus}
            </div>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            {CRM_CATEGORIES.map((cat) => {
              const count = cat.id === 'all' ? list.length : (categoryCounts.get(cat.id) ?? 0);
              if (cat.id !== 'all' && count === 0) return null;
              const active = contactFilter === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setContactFilter(cat.id)}
                  className={`rounded-full border px-3 py-1 text-[11px] font-semibold transition-colors ${
                    active
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border bg-card text-muted-foreground hover:border-primary hover:text-primary'
                  }`}
                >
                  {cat.label} ({count})
                </button>
              );
            })}
            <div className="relative ml-auto min-w-[220px] flex-1 sm:max-w-xs">
              <Search size={13} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                value={contactSearch}
                onChange={(e) => setContactSearch(e.target.value)}
                placeholder="Search guest, city, phone, tag…"
                className="w-full rounded-full border border-border bg-card py-1.5 pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
              />
            </div>
          </div>

          <div className="mt-3 flex items-start gap-2 rounded-xl border border-border bg-card p-4">
            <BellOff size={15} className="mt-0.5 shrink-0 text-muted-foreground" />
            <p className="text-xs leading-5 text-muted-foreground">
              Offers go only to guests marked as agreed. Mark a guest agreed only
              after they have said yes to hearing from you. A guest who sends
              STOP on WhatsApp is opted out at once, and nothing is sent back.
            </p>
          </div>

          <div className={TABLE_SCROLL}>
            <table className="w-full min-w-[820px] border-collapse text-sm">
              <thead className={TABLE_HEAD}>
                <tr className="border-b border-border text-left text-[10px] uppercase tracking-[.08em] text-muted-foreground">
                  <th className="px-5 py-3 font-bold">Guest & Category</th>
                  <th className="px-5 py-3 font-bold">Phone / Tags</th>
                  <th className="px-5 py-3 text-right font-bold">Stays</th>
                  <th className="px-5 py-3 text-right font-bold">Spent</th>
                  <th className="px-5 py-3 font-bold">Last seen</th>
                  <th className="px-5 py-3 font-bold">Marketing</th>
                  <th className="px-5 py-3 text-right font-bold">Action</th>
                </tr>
              </thead>
              <tbody>
                {contacts.isLoading && (
                  <tr>
                    <td colSpan={7} className="px-5 py-6 text-muted-foreground">
                      Loading…
                    </td>
                  </tr>
                )}

                {!contacts.isLoading && filteredContacts.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-5 py-6 text-muted-foreground">
                      {list.length === 0
                        ? 'No contacts yet. Click "Scrape & Sync DB" to populate from existing bookings and chats.'
                        : 'No guests match the current filter.'}
                    </td>
                  </tr>
                )}

                {CATEGORY_ORDER.map((cat) => {
    const group = groupedContacts.get(cat);
    if (!group || group.length === 0) return null;
    const catLabel = CRM_CATEGORIES.find((c) => c.id === cat)?.label ?? cat;
    const rows: React.ReactNode[] = [
      <tr key={`${cat}-header`} className="bg-secondary/30 border-y border-border">
        <th colSpan={7} className="px-5 py-2 text-left text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {catLabel} ({group.length})
        </th>
      </tr>,
    ];
    for (const contact of group) {
      const contactCat = getContactCategory(contact);
      const contactCatLabel = CRM_CATEGORIES.find((c) => c.id === contactCat)?.label ?? 'General';
      const displayTags = (contact.crmTags ?? []).filter((t) => t !== contactCatLabel).slice(0, 4);
      rows.push(
        <tr
          key={contact.phone}
          className="border-b border-border last:border-0"
          data-testid={`row-contact-${contact.phone}`}
        >
          <td className="px-5 py-3 font-medium text-foreground">
            <div className="flex flex-wrap items-center gap-2">
              <span>{contact.name ?? '—'}</span>
              <span
                className={`rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-[.06em] ${
                  CRM_CATEGORY_STYLE[contactCat] ?? CRM_CATEGORY_STYLE.general
                }`}
              >
                {contactCatLabel}
              </span>
            </div>
                        {(contact.city || contact.email) && (
                          <p className="mt-0.5 text-[11px] font-normal text-muted-foreground">
                            {[contact.city, contact.email].filter(Boolean).join(' · ')}
                          </p>
                        )}
                      </td>
                      <td className="px-5 py-3">
                        <div className="font-mono-ui text-[11px] text-muted-foreground">
                          {contact.phone}
                        </div>
                        {displayTags.length > 0 && (
                          <div className="mt-1 flex flex-wrap gap-1">
                            {displayTags.map((tag) => (
                              <span
                                key={tag}
                                className="rounded bg-secondary/50 px-1.5 py-0.5 text-[10px] text-muted-foreground"
                              >
                                {tag}
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className="px-5 py-3 text-right tabular-nums text-muted-foreground">
                        {contact.stays}
                        {contact.enquiryCount > 0 && (
                          <span className="ml-1 text-[10px]">
                            (+{contact.enquiryCount} enq)
                          </span>
                        )}
                      </td>
                      <td className="px-5 py-3 text-right tabular-nums text-foreground">
                        {formatRupees(contact.totalSpentPaise)}
                      </td>
                      <td className="px-5 py-3 text-muted-foreground">
                        {contact.lastStay
                          ? format(parseISO(contact.lastStay), 'd MMM yyyy')
                          : contact.lastEnquiry
                            ? `enq ${format(parseISO(contact.lastEnquiry), 'd MMM')}`
                            : '—'}
                      </td>
                      <td className="px-5 py-3">
                        {(() => {
                          const consent = consentView(contact);
                          return (
                            <div className="flex flex-col items-start gap-1">
                              <span
                                className={`text-xs font-semibold ${
                                  consent.state === 'agreed'
                                    ? 'text-primary'
                                    : consent.state === 'opted_out'
                                      ? 'text-[#A65E45]'
                                      : 'text-muted-foreground'
                                }`}
                              >
                                {consent.label}
                              </span>
                              {consent.detail && (
                                <span className="text-[11px] text-muted-foreground">{consent.detail}</span>
                              )}
                              <button
                                type="button"
                                onClick={() =>
                                  setOptOut.mutate({ phone: contact.phone, optOut: consent.nextOptOut })
                                }
                                disabled={setOptOut.isPending}
                                className="min-h-8 rounded-full border border-border px-3 text-[11px] font-semibold text-muted-foreground transition-colors hover:border-primary hover:text-primary disabled:opacity-50"
                                data-testid={`button-optout-${contact.phone}`}
                              >
                                {consent.action}
                              </button>
                            </div>
                          );
                        })()}
                      </td>
                      <td className="px-5 py-3 text-right">
                        {renderWhatsAppButton(
                          contact,
                          guestStays,
                          sendCheckinWhatsApp,
                          createOnboarding,
                          freshFor,
                        )}
                      </td>
                    </tr>
                  );
    }
    return rows;
  })}
</tbody>
            </table>
          </div>
        </section>
        )}
    </>
  );

  if (embedded) return <div className="min-w-0 p-4 text-foreground md:p-5">{content}</div>;

  return (
    <div className="min-h-[100dvh] bg-background text-foreground">
      <AdminHeader eyebrow="Guests" title="Enquiries & contacts" />
      <main className="mx-auto max-w-[1180px] px-5 py-8 md:px-8 md:py-10">{content}</main>
    </div>
  );
}

function prettyGuestDate(value: string): string {
  return format(parseISO(value), 'd MMMM yyyy (EEEE)');
}

/**
 * Sent when the owner rejects one or more guests' IDs: names each guest and
 * what to fix, says the others are accepted, and gives the link and checklist.
 */
function buildGuestIdsRejectedMessage(stay: GuestStay, rejected: Array<{ slot: number; name: string; reason: string }>, acceptedNames: string[], verificationUrl: string, deadline?: string | null): string {
  const first = (stay.guestName ?? '').trim().split(/\s+/)[0] || 'there';
  const by = prettyDeadline(deadline);
  return [
    `Hello ${first} 🌿`,
    '',
    `Thank you for uploading the IDs for your stay at Raj Kuthir Homestays – Sobuj Potro (${prettyGuestDate(stay.checkIn)} to ${prettyGuestDate(stay.checkOut)}). ${rejected.length === 1 ? 'One ID needs' : 'These IDs need'} to be uploaded again:`,
    '',
    ...rejected.map((r) => `❌ Guest ${r.slot} (${r.name}) – Reason: ${r.reason}`),
    ...(acceptedNames.length ? ['', `✅ Accepted, nothing more needed: ${acceptedNames.join(', ')}`] : []),
    '',
    `📄 Re-upload ${rejected.length === 1 ? 'that ID' : 'those IDs'} here (the accepted guests are already done):`,
    verificationUrl,
    '',
    `✅ How to upload`,
    ...UPLOAD_INSTRUCTIONS.map((line) => `• ${line}`),
    '',
    `⏰ Please complete this${by ? ` by ${by}` : ''}, at least 48 hours before check-in. Without verified IDs, check-in may be denied as per the booking terms.`,
    '',
    `Need help? Call or WhatsApp +91 62903 99165.`,
    '',
    `Warm regards,`,
    `Team Raj Kuthir Homestays – Sobuj Potro`,
  ].join('\n');
}

function buildDocumentsRejectedMessage(stay: GuestStay, reason: string, verificationUrl: string, deadline?: string | null): string {
  const first = (stay.guestName ?? '').trim().split(/\s+/)[0] || 'there';
  const by = prettyDeadline(deadline);
  return [
    `Hello ${first} 🌿`,
    '',
    `Thank you for uploading your ID for your stay at Raj Kuthir Homestays – Sobuj Potro (${prettyGuestDate(stay.checkIn)} to ${prettyGuestDate(stay.checkOut)}). Unfortunately we could not accept it.`,
    '',
    `❌ Reason: ${reason.trim()}`,
    '',
    `📄 Please upload again here:`,
    verificationUrl,
    '',
    `✅ How to upload`,
    ...UPLOAD_INSTRUCTIONS.map((line) => `• ${line}`),
    '',
    `⏰ Please complete this${by ? ` by ${by}` : ''}, at least 48 hours before check-in. Without verified IDs, check-in may be denied as per the booking terms.`,
    '',
    `Need help? Call or WhatsApp +91 62903 99165.`,
    '',
    `Warm regards,`,
    `Team Raj Kuthir Homestays – Sobuj Potro`,
  ].join('\n');
}

/*
 * Sorting for the guest stays table. Every column but Action sorts; clicking
 * the active column flips direction. Default: Stay ascending, which means
 * upcoming and in-house stays first, soonest arrival at the top, then past
 * stays most recent first, and cancelled bookings last. Stay descending is
 * plain latest check-in first.
 */
type StaySortKey = 'guest' | 'stay' | 'booked' | 'verification' | 'documents';

const STAY_COLUMNS: Array<{ key: StaySortKey; label: string }> = [
  { key: 'guest', label: 'Guest' },
  { key: 'stay', label: 'Stay' },
  { key: 'booked', label: 'Booked' },
  { key: 'verification', label: 'Verification' },
  { key: 'documents', label: 'Documents' },
];

/** Names read A→Z first; dates and counts read newest / most first. */
const STAY_SORT_FIRST_DIR: Record<StaySortKey, 'asc' | 'desc'> = {
  guest: 'asc',
  stay: 'asc',
  booked: 'desc',
  verification: 'asc',
  documents: 'desc',
};

/** Most in need of attention first when sorting ascending. */
function verificationRank(stay: GuestStay): number {
  const verified = stay.onboardingStatus === 'verified';
  const deadlinePassed = Boolean(
    stay.verificationDeadline && new Date(stay.verificationDeadline).getTime() <= Date.now() && !verified,
  );
  if (deadlinePassed) return 0;
  if (stay.onboardingStatus === 'submitted') return 1;
  if (!verified) return 2;
  return 3;
}

function stayValue(stay: GuestStay, key: StaySortKey): string | number {
  switch (key) {
    case 'guest':
      return (stay.guestName ?? '').trim().toLowerCase() || '\uffff';
    case 'stay':
      return stay.checkIn;
    case 'booked':
      return stay.createdAt;
    case 'verification':
      return verificationRank(stay);
    case 'documents':
      return stay.documents.verified + stay.documents.submitted + stay.documents.rejected + stay.documents.pending;
  }
}

/** 0 = upcoming or in the house now, 1 = already left, 2 = cancelled. */
function stayPhase(stay: GuestStay, today: string): number {
  if (stay.status === 'cancelled') return 2;
  return stay.checkOut > today ? 0 : 1;
}

function sortStays(stays: GuestStay[], key: StaySortKey, dir: 'asc' | 'desc'): GuestStay[] {
  if (key === 'stay' && dir === 'asc') {
    const today = format(new Date(), 'yyyy-MM-dd');
    return [...stays].sort((a, b) => {
      const phase = stayPhase(a, today) - stayPhase(b, today);
      if (phase !== 0) return phase;
      // Upcoming: soonest first. Past and cancelled: most recent first.
      const byDate = a.checkIn.localeCompare(b.checkIn);
      return stayPhase(a, today) === 0 ? byDate : -byDate;
    });
  }
  const sign = dir === 'asc' ? 1 : -1;
  return [...stays].sort((a, b) => {
    const x = stayValue(a, key);
    const y = stayValue(b, key);
    if (x < y) return -sign;
    if (x > y) return sign;
    // Ties fall back to the default order, so the list never shuffles.
    return a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0;
  });
}

function SortableHeader({
  label,
  active,
  dir,
  onSort,
  testId,
}: {
  label: string;
  active: boolean;
  dir: 'asc' | 'desc';
  onSort: () => void;
  testId: string;
}) {
  const Icon = !active ? ArrowUpDown : dir === 'asc' ? ArrowUp : ArrowDown;
  return (
    <th className="px-5 py-3 font-bold" aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        onClick={onSort}
        className={`flex items-center gap-1.5 uppercase tracking-[.08em] transition-colors hover:text-primary ${active ? 'text-primary' : ''}`}
        data-testid={testId}
      >
        {label} <Icon size={11} className={active ? '' : 'opacity-50'} />
      </button>
    </th>
  );
}

/**
 * The review ask, sent by hand from the owner's own WhatsApp.
 *
 * The server already queues a `review_request` for the day after check-out,
 * but marketing messages wait as drafts for approval and the WhatsApp Business
 * API is not live yet, so in practice no guest has received one. This is the
 * same message, sent the way quotes are sent today. It links straight to
 * Google's "write a review" box rather than the listing, and asks only for an
 * honest review: no rating is suggested and nothing is offered in return.
 */
function todayInIndia(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

/**
 * Available from the day after check-in, so the owner can ask while the guest
 * is still in the house and keep following up after they leave. It is a plain
 * WhatsApp link: press it as often as a follow-up is worth sending.
 */
function canAskForReview(stay: GuestStay): boolean {
  return stay.status !== 'cancelled' && stay.checkIn < todayInIndia();
}

/**
 * After check-out this is the same message the review queue uses — the
 * variant picked the same way (pets, then 1-night, else general) — kept in
 * step with REVIEW TEXTS in api-server/src/lib/review-rules.ts. The same
 * words for every guest: never "if you enjoyed it".
 */
function buildReviewMessage(stay: GuestStay): string {
  const first = (stay.guestName ?? '').trim().split(/\s+/)[0] || 'there';
  const url = CONFIG.leaveReviewUrl;
  const lines = (...paragraphs: string[]) =>
    [...paragraphs, 'Warm Regards,\nSourja Mukherjee\nRaj Kuthir Homestays – Sobuj Potro'].join('\n\n');
  if (stay.checkOut > todayInIndia()) {
    return lines(
      `Hello ${first},`,
      `We hope you are enjoying your stay at Sobuj Potro. Whenever you have a minute, a short Google review would mean a lot and helps other travellers find us:\n${url}`,
    );
  }
  if ((stay.pets ?? 0) > 0) {
    return lines(
      `Hi ${first},`,
      `It was a pleasure hosting you and your pet at Raj Kuthir Homestays – Sobuj Potro. We hope the drive home was smooth.`,
      `Finding a genuinely pet-friendly stay in Bolpur is hard for many pet parents, so your review would help them a lot:\n${url}`,
      `Feel free to mention how your pet took to the garden.`,
    );
  }
  if (nightsBetween(stay.checkIn, stay.checkOut) === 1) {
    return lines(
      `Namaskar ${first},`,
      `Thank you for choosing Raj Kuthir Homestays – Sobuj Potro for your Santiniketan getaway.`,
      `Could you share a quick Google review of your stay?\n${url}`,
      `Your favourite part, in a line, helps other travellers find us on Google Maps.`,
    );
  }
  return lines(
    `Hi ${first},`,
    `Thank you for staying with us at Raj Kuthir Homestays – Sobuj Potro. We hope you reached home safely and enjoyed your time in Santiniketan.`,
    `Google reviews help other travellers find our private 2-bedroom villa. If you have a minute, we'd really appreciate a few words about your stay:\n${url}`,
    `Even a line about what you liked most helps future guests know what to expect.`,
  );
}

function reviewRequestUrl(stay: GuestStay): string {
  // Numbers are stored as the bare 10 digits; wa.me needs the country code.
  const digits = (stay.guestPhone ?? '').replace(/\D/g, '').replace(/^0+/, '');
  const phone = digits.length === 10 ? `91${digits}` : digits;
  return `https://wa.me/${phone}?text=${encodeURIComponent(buildReviewMessage(stay))}`;
}

function nightsBetween(checkIn: string, checkOut: string): number {
  return Math.max(0, Math.round((Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / 86400000));
}

function money(paise: number | null): string {
  if (paise == null) return 'To be confirmed';
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(paise / 100);
}

function buildGuestWhatsAppMessage(stay: GuestStay, verificationUrl: string): string {
  const nights = nightsBetween(stay.checkIn, stay.checkOut);
  const total = money(stay.grossPaise);
  const advance = money(stay.receivedPaise);
  const due = guestBalancePaise(stay);
  const balance = due != null ? money(due) : 'To be confirmed';
  // A channel-prepaid guest sees only that they are paid up: our gross and
  // payout figures are the channel's business with us, not the guest's.
  const paymentLines = PREPAID_CHANNELS.has(stay.source)
    ? `- Paid in full via ${SOURCE_LABELS[stay.source] ?? stay.source} ✅\n- Nothing further is due for the booking`
    : `- Total Booking Amount: ₹${total}\n- Advance Received: ₹${advance} ✅\n- Balance Amount Due: ₹${balance} (Payable at the property during check-in)`;
  return `Greetings from Raj Kuthir Homestays – Sobuj Potro, Shantiniketan! 🌿\n\nDear ${stay.guestName ?? 'Guest'},\n\nThank you for choosing Raj Kuthir Homestays – Sobuj Potro. We are pleased to confirm your booking.\n\n🔴 IMPORTANT – ACTION REQUIRED BEFORE ARRIVAL\n\n📄 Document Verification / Pre-Arrival Check-in:\n${verificationUrl}\n\nPlease complete the mandatory guest information and ID document verification at least 48 hours before your scheduled check-in time.\n\n⚠️ Failure to complete the mandatory verification within this timeframe may result in check-in being denied without refund, in accordance with the booking terms.\n\n📅 Check-in: ${prettyGuestDate(stay.checkIn)} – ${CHECK_IN_TIME} onwards\n📅 Check-out: ${prettyGuestDate(stay.checkOut)} – ${CHECK_OUT_TIME}\n👥 Guests: ${stay.guests ?? 'As booked'}\n🏡 Accommodation: Entire Two-Bedroom Villa${nights ? ` (${nights} Nights)` : ''}${stay.pets ? `\n🐾 Pets: ${stay.pets}` : ''}\n\n💰 Booking Details\n\n${paymentLines}\n- Refundable security deposit: ₹2,500, paid online before check-in and refunded after check-out\n\n📍 Google Maps: https://maps.app.goo.gl/aEdaJaaeEy1DZ8Ps8?g_st=ac\n\n📞 Contact Numbers\n- Host: +91 62903 99165\n- Designated Caretaker: +91 78726 85558\n\nAdditional Information\n\n- High-speed Wi-Fi is available and suitable for work/staycations.\n- Cafe Soi, located within the premises, serves snacks and beverages.\n- Home-cooked meals from the caretaker depend on availability and need prior notice; please discuss the menu and charges with them directly.\n- Zomato is available in the area with multiple restaurant options. Delivery availability and timings may vary depending on weather and local conditions.\n- Basic cooking utensils are available for simple meals. Additional utensils for elaborate cooking can be arranged subject to availability. Guests are also welcome to bring their own induction/microwave-compatible cookware if required.\n\nWe look forward to hosting you and wish you a wonderful stay at Raj Kuthir Homestays – Sobuj Potro.\n\nWarm regards,\nTeam Raj Kuthir Homestays – Sobuj Potro`;
}

/**
 * Sent once verification is complete, in place of the documents message.
 *
 * Self-contained on purpose: no link to open and nothing to log in to. Times
 * come from the house rules, Wi-Fi, arrival notes and contacts from the
 * arrival pack the owner maintains, and the map link and fallback numbers
 * match the booking confirmation. Written so the automated check-in reminder
 * can send the same words later.
 */
/**
 * Channels where the guest pays the full price to the channel at booking.
 *
 * For these, gross minus what has reached us is the channel's commission and
 * TDS — our cost, never the guest's. Showing it as "balance payable at
 * check-in" asked a fully-paid MMT guest for ₹1,280 he did not owe.
 * Booking.com is left out because it can be pay-at-property.
 */
const PREPAID_CHANNELS = new Set<string>(['airbnb', 'makeMyTrip']);

/** What the guest still owes us at the door, or null when unknown. */
function guestBalancePaise(stay: GuestStay): number | null {
  if (PREPAID_CHANNELS.has(stay.source)) return 0;
  if (stay.grossPaise == null || stay.receivedPaise == null) return null;
  // Booking.com paid out: the gap is its commission (guest-file.ts channelPayment).
  if (channelPayment(stay)) return 0;
  return Math.max(0, stay.grossPaise - stay.receivedPaise);
}

function buildCheckinWhatsAppMessage(stay: GuestStay, info: ArrivalInfo | null): string {
  const first = (stay.guestName ?? '').trim().split(/\s+/)[0] || 'there';
  const nights = nightsBetween(stay.checkIn, stay.checkOut);
  const balancePaise = guestBalancePaise(stay);

  const wifi = info && (info.wifiSsid || info.wifiPassword) // never the password itself (owner, 28 Dec 2026)
    ? [
        '',
        `📶 Wi-Fi`,
        ...(info.wifiSsid ? [`- Network: ${info.wifiSsid}`] : []),
        "- Join: open https://rajkuthirhomestays.casa/arrive and we'll send your stay page with the Wi-Fi QR",
      ]
    : [];

  const arrival = info?.arrival.trim()
    ? ['', `🧭 Arriving at the villa`, info.arrival.trim()]
    : [];

  const contacts = info && info.contacts.length > 0
    ? info.contacts.map((c) => `- ${c.label || 'Contact'}${c.name ? ` (${c.name})` : ''}: ${c.phone}`)
    : [
        `- Caretaker (arrival, meals, local help): ${CONFIG.caretakerPhone}`,
        `- Host: ${CONFIG.hostPhone}`,
      ];

  const lines = [
    `Hello ${first} 🌿`,
    '',
    `Thank you — your verification is complete and you are all set for your stay at Raj Kuthir Homestays – Sobuj Potro.`,
    '',
    `📅 Check-in: ${prettyGuestDate(stay.checkIn)} – ${CHECK_IN_TIME} onwards`,
    `📅 Check-out: ${prettyGuestDate(stay.checkOut)} – ${CHECK_OUT_TIME}`,
    `🏡 Entire Two-Bedroom Villa${nights ? ` (${nights} Night${nights === 1 ? '' : 's'})` : ''}`,
    `👥 Guests: ${stay.guests ?? 'As booked'}${stay.pets ? ` · 🐾 Pets: ${stay.pets}` : ''}`,
    ...(stay.reference ? [`🔖 Booking reference: ${stay.reference}`] : []),
    '',
    `📍 Google Maps: https://maps.app.goo.gl/aEdaJaaeEy1DZ8Ps8?g_st=ac`,
    ...arrival,
    ...wifi,
    ...(balancePaise && balancePaise > 0
      ? ['', `💰 Balance payable at check-in: ₹${money(balancePaise)}`]
      : []),
    '',
    `🔐 Refundable security deposit: ₹2,500, paid online before check-in and refunded after check-out`,
    '',
    `📞 Who to call`,
    ...contacts,
    `Do let the caretaker know your expected arrival time so the house is ready for you.`,
    '',
    `📋 Our house rules are attached to this chat as a PDF.`,
    '',
    `Safe travels — we look forward to welcoming you.`,
    '',
    `Warm regards,`,
    `Team Raj Kuthir Homestays – Sobuj Potro`,
  ];
  return lines.join('\n');
}

function buildManagementMessage(
  dto: ManagementGuestVerification,
  managementUrl: string,
): string {
  // Note the parameter type. This function cannot reach a financial field
  // because it is never given one.
  const docs = [
    ...(dto.documents.verified
      ? [`${dto.documents.verified} ID document${dto.documents.verified === 1 ? '' : 's'} \u2014 Verified`]
      : []),
    ...(dto.documents.submitted
      ? [`${dto.documents.submitted} ID document${dto.documents.submitted === 1 ? '' : 's'} \u2014 Uploaded / Pending verification`]
      : []),
    ...(dto.documents.rejected
      ? [`${dto.documents.rejected} ID document${dto.documents.rejected === 1 ? '' : 's'} \u2014 Rejected`]
      : []),
  ];

  const READINESS: Record<ManagementGuestVerification['readiness'], string> = {
    ready: 'Ready for check-in \u2014 all documents verified',
    documents_submitted: 'Documents uploaded \u2014 awaiting verification',
    awaiting_documents: 'Awaiting guest documents',
    // Reported, never acted on. The property decides what happens to the
    // booking; this system does not cancel or refuse anything.
    deadline_passed: 'Verification deadline passed \u2014 property to decide on check-in',
    blocked: 'Check-in blocked \u2014 property to decide',
  };

  return [
    'SOBUJ POTRO \u2014 GUEST ARRIVAL / VERIFICATION',
    '',
    `Guest: ${dto.guestName ?? 'Not provided'}`,
    `Number: ${dto.guestPhone ?? 'Not provided'}`,
    `Check-in: ${prettyGuestDate(dto.checkIn)}`,
    `Check-out: ${prettyGuestDate(dto.checkOut)}`,
    '',
    'Guest ID documents:',
    ...(docs.length ? docs.map((doc, i) => `${i + 1}. ${doc}`) : ['1. No documents uploaded yet']),
    '',
    `Status: ${READINESS[dto.readiness]}`,
    '',
    'Secure document access:',
    managementUrl,
  ].join('\n');
}

function Heading({
  icon,
  title,
  description,
  action,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div>
        <p className="flex items-center gap-2 text-[10px] font-bold uppercase tracking-[.12em] text-accent">
          {icon}
          {title}
        </p>
        <p className="mt-2 max-w-[600px] text-sm leading-6 text-muted-foreground">
          {description}
        </p>
      </div>
      {action}
    </div>
  );
}

/**
 * What is happening to these dates right now.
 *
 * Four states, and the one that matters is "released" — it is the only one
 * that means the owner is free to sell the dates to somebody else, and it
 * arrives without anybody doing anything.
 */
function HoldBadge({ hold }: { hold: HoldState }) {
  if (hold.state === 'paid') {
    return (
      <span className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-[.07em] text-[#4b5340]">
        <Timer size={11} /> Advance received{' '}
        {format(parseISO(hold.paidAt), 'd MMM')}
      </span>
    );
  }

  if (hold.state === 'held') {
    return (
      <span
        className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-[.07em] text-primary"
        title={`Releases ${format(parseISO(hold.expiresAt), "d MMM, h:mm a")}`}
      >
        <Timer size={11} /> Held · {hold.hoursLeft}h left
      </span>
    );
  }

  if (hold.state === 'released') {
    return (
      <span
        className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-[.07em] text-[#A65E45]"
        title={`Released ${format(parseISO(hold.expiresAt), "d MMM, h:mm a")}`}
      >
        <Timer size={11} /> Released — dates back on sale
      </span>
    );
  }

  return null;
}
