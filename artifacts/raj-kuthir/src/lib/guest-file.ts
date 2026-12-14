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
}): NextStep {
  const { booking, enquiry, failed, today } = input;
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
  if (enquiry) {
    if (enquiry.quotedTotalPaise == null) return { text: 'Send this guest a quote.', detail: null, action: 'quote' };
    return {
      text: 'Quote sent. Waiting for the advance.',
      detail: `${rupees(enquiry.quotedAdvancePaise)} advance on ${rupees(enquiry.quotedTotalPaise)}.`,
      action: null,
    };
  }
  return { text: 'No stay linked to this chat.', detail: null, action: 'link_booking' };
}

/** The stay from enquiry to refund, one row per stage. */
export function stayChecklist(booking: GuestFileBooking | null, enquiry: GuestFileEnquiry | null): CheckRow[] {
  const rows: CheckRow[] = [];
  if (enquiry) {
    rows.push(
      enquiry.quotedTotalPaise == null
        ? { label: 'Quote sent', state: 'todo', value: 'not yet' }
        : { label: 'Quote sent', state: 'done', value: rupees(enquiry.quotedTotalPaise) },
    );
  }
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

/** Money lines for the guest file; the balance is worked out, never typed. */
export function moneyLines(booking: GuestFileBooking | null, enquiry: GuestFileEnquiry | null) {
  if (live(booking) && booking.grossPaise != null) {
    const received = booking.receivedPaise ?? 0;
    return {
      lines: [
        { label: 'Stay total', value: rupees(booking.grossPaise) },
        { label: 'Received', value: received ? `−${rupees(received)}` : rupees(0) },
      ],
      total: { label: 'Balance', value: rupees(Math.max(booking.grossPaise - received, 0)) },
    };
  }
  if (enquiry?.quotedTotalPaise != null) {
    return {
      lines: [{ label: 'Quoted', value: rupees(enquiry.quotedTotalPaise) }],
      total: { label: 'Advance asked', value: rupees(enquiry.quotedAdvancePaise) },
    };
  }
  return null;
}
