/**
 * Pure rules for the guest file beside a WhatsApp chat: the one next step,
 * the stay checklist and the money lines. No React, no network.
 */

export type GuestFileBooking = {
  reference: string | null;
  source: string;
  checkIn: string;
  checkOut: string;
  status: string;
  grossPaise: number | null;
  receivedPaise: number | null;
  depositStatus: 'paid' | 'refunded' | 'pending' | 'none';
  verifiedDocs: number;
  totalDocs: number;
};

export type GuestFileEnquiry = {
  status: string;
  quotedTotalPaise: number | null;
  quotedAdvancePaise: number | null;
};

/** One quote the guest was sent, by anyone on any channel (newest first in the file). */
export type GuestFileQuote = {
  checkIn: string | null;
  checkOut: string | null;
  adults: number;
  children: number;
  pets: number;
  totalPaise: number;
  advancePaise: number;
  channel: 'whatsapp' | 'instagram' | 'book_pay';
  sentBy: 'owner' | 'hermes' | 'website';
  sentAt: string;
};

export type GuestFileFailed = { id: string; label: string };

export type NextAction = 'resend' | 'quote' | 'link_booking' | 'id_request' | 'deposit_link' | null;

export type NextStep = { text: string; detail: string | null; action: NextAction; messageId?: string };

export type CheckState = 'done' | 'partial' | 'todo' | 'later';
export type CheckRow = { label: string; state: CheckState; value: string };

export const DEPOSIT_PAISE = 250_000;

export function rupees(paise: number | null | undefined): string {
  if (typeof paise !== 'number') return '—';
  return `₹${Math.round(paise / 100).toLocaleString('en-IN')}`;
}

const live = (b: GuestFileBooking | null): b is GuestFileBooking => Boolean(b && b.status !== 'cancelled');

/** The single most useful thing to do for this guest now. `today` is YYYY-MM-DD in India. */
export function nextStep(input: {
  booking: GuestFileBooking | null;
  enquiry: GuestFileEnquiry | null;
  failed: GuestFileFailed[];
  today: string;
  /** The newest quote sent, which may be a chat quote with no enquiry behind it yet. */
  quote?: GuestFileQuote | null;
}): NextStep {
  const { booking, enquiry, failed, today } = input;
  const sent = quotedAmounts(enquiry, input.quote ?? null);
  if (failed.length) {
    const first = failed[0]!;
    return {
      text: `${first.label} didn't go out.`,
      detail: failed.length > 1 ? `${failed.length - 1} more failed below.` : null,
      action: 'resend',
      messageId: first.id,
    };
  }
  if (live(booking)) {
    const stayOver = booking.checkOut < today;
    if (!stayOver && booking.verifiedDocs < Math.max(booking.totalDocs, 1)) {
      return {
        text: booking.totalDocs
          ? `IDs: ${booking.verifiedDocs} of ${booking.totalDocs} verified.`
          : 'No guest IDs uploaded yet.',
        detail: 'Arrival messages and the confirmation PDF wait for verified IDs.',
        action: 'id_request',
      };
    }
    if (!stayOver && (booking.depositStatus === 'pending' || booking.depositStatus === 'none')) {
      return {
        text: `The ${rupees(DEPOSIT_PAISE)} deposit isn't paid.`,
        detail: 'Wi‑Fi and check-in details stay on hold until it is.',
        action: 'deposit_link',
      };
    }
    if (stayOver && booking.depositStatus === 'paid') {
      return { text: `Refund the ${rupees(DEPOSIT_PAISE)} deposit.`, detail: 'Checkout has passed.', action: null };
    }
    return { text: 'Nothing needs you for this guest.', detail: null, action: null };
  }
  if (sent) {
    return {
      text: 'Quote sent. Waiting for the advance.',
      detail: `${rupees(sent.advancePaise)} advance on ${rupees(sent.totalPaise)}.`,
      action: null,
    };
  }
  if (enquiry) return { text: 'Send this guest a quote.', detail: null, action: 'quote' };
  return { text: 'No stay linked to this chat.', detail: null, action: 'link_booking' };
}

/** What the guest was last quoted: the newest logged quote, else the enquiry's own. Null when none. */
function quotedAmounts(enquiry: GuestFileEnquiry | null, quote: GuestFileQuote | null): { totalPaise: number; advancePaise: number | null } | null {
  if (quote) return { totalPaise: quote.totalPaise, advancePaise: quote.advancePaise };
  if (enquiry?.quotedTotalPaise != null) return { totalPaise: enquiry.quotedTotalPaise, advancePaise: enquiry.quotedAdvancePaise };
  return null;
}

/** The stay from enquiry to refund, one row per stage. */
export function stayChecklist(booking: GuestFileBooking | null, enquiry: GuestFileEnquiry | null, quote: GuestFileQuote | null = null): CheckRow[] {
  const rows: CheckRow[] = [];
  const sent = quotedAmounts(enquiry, quote);
  if (sent) rows.push({ label: 'Quote sent', state: 'done', value: rupees(sent.totalPaise) });
  else if (enquiry) rows.push({ label: 'Quote sent', state: 'todo', value: 'not yet' });
  if (!live(booking)) {
    rows.push({ label: 'Booked', state: booking ? 'todo' : 'later', value: booking ? 'cancelled' : 'not yet' });
    return rows;
  }
  rows.push({ label: 'Booked', state: 'done', value: booking.reference ?? booking.source });
  const received = booking.receivedPaise ?? 0;
  const gross = booking.grossPaise;
  rows.push({
    label: 'Stay paid',
    state: gross != null && received >= gross ? 'done' : received > 0 ? 'partial' : 'todo',
    value: gross != null ? `${rupees(received)} of ${rupees(gross)}` : rupees(received),
  });
  const ids = booking.verifiedDocs >= Math.max(booking.totalDocs, 1);
  rows.push({
    label: 'IDs verified',
    state: ids ? 'done' : booking.verifiedDocs > 0 ? 'partial' : 'todo',
    value: booking.totalDocs ? `${booking.verifiedDocs} of ${booking.totalDocs}` : 'none uploaded',
  });
  const deposit = booking.depositStatus;
  rows.push({
    label: 'Deposit',
    state: deposit === 'paid' || deposit === 'refunded' ? 'done' : 'todo',
    value: deposit === 'paid' || deposit === 'refunded' ? `${rupees(DEPOSIT_PAISE)} paid` : 'not paid',
  });
  rows.push({
    label: 'Deposit refund',
    state: deposit === 'refunded' ? 'done' : 'later',
    value: deposit === 'refunded' ? 'refunded' : 'after 11 am checkout',
  });
  return rows;
}
