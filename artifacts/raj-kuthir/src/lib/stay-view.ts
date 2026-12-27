/** Small, pure helpers for the guest's own pages (Deposit, StayApp). Dates are ISO days on India's calendar. */

export const todayInIndia = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);

const fmt = (iso: string, options: Intl.DateTimeFormatOptions) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { timeZone: 'UTC', ...options });

/** "24 Dec" */
export const shortDay = (iso: string) => fmt(iso, { day: 'numeric', month: 'short' });
/** "Sat 26 Dec" */
export const weekDay = (iso: string) => `${fmt(iso, { weekday: 'short' })} ${shortDay(iso)}`;
/** "24 to 26 Dec", or "30 Dec to 2 Jan" across months. */
export const stayDates = (from: string, to: string) => `${from.slice(0, 7) === to.slice(0, 7) ? Number(from.slice(8)) : shortDay(from)} to ${shortDay(to)}`;

/** "11:00 AM" as "11 am", and "12:00 PM" as "12 noon". */
export const clock = (time: string) => time.toLowerCase().replace(':00', '').replace('12 pm', '12 noon');

// shortcut: the 2026 mela dates are typed in (as on the Poush Mela page); update them with that page each year.
export const MELA = { from: '2026-12-23', to: '2026-12-28' };

/** The mela leads Explore while it is on for this guest: during their stay, and not already over. */
export const melaOn = (stay: { checkIn: string; checkOut: string }, today: string) => stay.checkIn <= MELA.to && stay.checkOut >= MELA.from && today <= MELA.to;

/** The closest place, to lead Explore the rest of the year. Distances are written "~4 km". */
export const nearest = <T extends { distance: string }>(places: readonly T[]): T =>
  places.reduce((a, b) => (km(b) < km(a) ? b : a));
const km = (p: { distance: string }) => parseFloat(p.distance.replace('~', ''));
