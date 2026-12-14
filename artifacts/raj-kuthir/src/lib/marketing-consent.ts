/**
 * How a guest's marketing choice reads in the console, and what the one
 * button beside it does. Offers go only to guests marked as agreed.
 */

export type ConsentFields = {
  marketingOptOut: boolean;
  marketingConsentAt?: string | null;
  marketingConsentSource?: string | null;
};

export type ConsentView = {
  state: 'agreed' | 'opted_out' | 'no_answer';
  label: string;
  /** When and how it was recorded, or null when nobody recorded it. */
  detail: string | null;
  /** The button's words, and the opt-out value it saves. */
  action: string;
  nextOptOut: boolean;
};

const SHORT_DATE = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  timeZone: 'Asia/Kolkata',
});

export function consentView(c: ConsentFields): ConsentView {
  const when = c.marketingConsentAt ? SHORT_DATE.format(new Date(c.marketingConsentAt)) : null;
  if (!c.marketingOptOut) {
    return {
      state: 'agreed',
      label: 'Agreed to offers',
      detail: when ? `You marked it ${when}` : null,
      action: 'Mark opted out',
      nextOptOut: true,
    };
  }
  if (c.marketingConsentSource === 'whatsapp_stop') {
    return {
      state: 'opted_out',
      label: 'Opted out',
      detail: when ? `Sent STOP on WhatsApp ${when}` : 'Sent STOP on WhatsApp',
      action: 'Mark agreed',
      nextOptOut: false,
    };
  }
  if (when) {
    return { state: 'opted_out', label: 'Opted out', detail: `You marked it ${when}`, action: 'Mark agreed', nextOptOut: false };
  }
  return { state: 'no_answer', label: 'No yes yet', detail: null, action: 'Mark agreed', nextOptOut: false };
}
