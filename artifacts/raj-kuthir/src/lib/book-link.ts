/**
 * A booking link with the stay already filled in, as the WhatsApp assistant sends it:
 *   /rates?in=2026-12-03&out=2026-12-04&adults=2&children=0&pets=0#rates-book-online
 * The page still asks the server for the price; the link only fills the form.
 */
export type LinkedStay = { checkIn: string; checkOut: string; adults: string; children: string; pets: string };

const ISO = /^\d{4}-\d{2}-\d{2}$/;

function count(raw: string | null, min: number, max: number, fallback: number): string | null {
  if (raw === null || raw === '') return String(fallback);
  if (!/^\d{1,2}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= min && n <= max ? String(n) : null;
}

/** The stay from a link's query string, or null when it carries none or anything is off. */
export function stayFromLink(search: string, today: string): LinkedStay | null {
  const params = new URLSearchParams(search);
  const checkIn = params.get('in') ?? '';
  const checkOut = params.get('out') ?? '';
  if (!ISO.test(checkIn) || !ISO.test(checkOut) || checkOut <= checkIn || checkIn < today) return null;
  const adults = count(params.get('adults'), 1, 5, 2);
  const children = count(params.get('children'), 0, 5, 0);
  const pets = count(params.get('pets'), 0, 4, 0);
  if (!adults || !children || !pets) return null;
  return { checkIn, checkOut, adults, children, pets };
}

/** "2 hours" or "45 minutes": how long paying holds the dates, from the server's minutes. */
export function holdLength(minutes: number): string {
  if (minutes % 60 !== 0) return `${minutes} minutes`;
  const hours = minutes / 60;
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}
