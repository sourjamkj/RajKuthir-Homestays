/**
 * The villa QR page (/stay): a guest in the villa orders from Cafe Soi or asks
 * the caretaker for something. Pure rules — the route in routes/guest.ts does
 * the lookup and the sending.
 *
 * Prices are always taken from the server's menu, never from the browser, so
 * a tampered cart cannot change what the café is told to charge.
 */

export type MenuLike = ReadonlyArray<{ groups: ReadonlyArray<{ items: ReadonlyArray<{ name: string; price: number }> }> }>;

export type CartLine = { name: string; price: number; qty: number; amount: number };
export type Priced = { ok: true; lines: CartLine[]; total: number } | { ok: false; error: string };

export type StayBooking = {
  status: string;
  guestName: string | null;
  guestPhone: string | null;
  guests: number | null;
  pets: number | null;
  checkIn: string;
  checkOut: string;
};

const MAX_LINES = 30;
const MAX_QTY = 20;

/** What the caretaker can be asked for. Bedding is the only paid item (owner, 30 Nov 2026). */
export const VILLA_REQUESTS = [
  { id: "towels", label: "Extra towels", price: 0, maxQty: 4 },
  { id: "refreshments", label: "Coffee & refreshments top-up", price: 0, maxQty: 1 },
  { id: "bedding", label: "Extra bedding (mattress, blanket, bedsheet, pillow)", price: 750, maxQty: 4 },
  { id: "wifi", label: "Help with the Wi-Fi", price: 0, maxQty: 1 },
  { id: "call", label: "Please call me", price: 0, maxQty: 1 },
] as const;

/** Where in the villa to bring it. One villa, so this stands in for a room number. */
export const VILLA_SPOTS = ["Garden", "Patio", "Living room", "Bedroom 1", "Bedroom 2"] as const;

export const VILLA_NAME = "Raj Kuthir villa (Sobuj Potro)";

/** Date (YYYY-MM-DD) and minutes past midnight in India. */
export function istClock(now: Date): { date: string; minutes: number } {
  const ist = new Date(now.getTime() + 330 * 60_000);
  return { date: ist.toISOString().slice(0, 10), minutes: ist.getUTCHours() * 60 + ist.getUTCMinutes() };
}

/** Staying right now: from the check-in date (early arrivals included) until 11 am on the check-out date. */
export function isInHouse(b: Pick<StayBooking, "status" | "checkIn" | "checkOut">, now: Date): boolean {
  if (b.status === "cancelled") return false;
  const { date, minutes } = istClock(now);
  if (date < b.checkIn) return false;
  return date < b.checkOut || (date === b.checkOut && minutes < 11 * 60);
}

/** Cafe Soi is open 10 am to 9 pm (CAFE_HOURS). */
export function cafeOpen(now: Date): boolean {
  const { minutes } = istClock(now);
  return minutes >= 10 * 60 && minutes < 21 * 60;
}

function qtyOf(raw: unknown, max: number): number | null {
  const qty = Number(raw);
  return Number.isInteger(qty) && qty >= 1 && qty <= max ? qty : null;
}

function finish(lines: CartLine[]): Priced {
  if (lines.length === 0) return { ok: false, error: "Add at least one item." };
  return { ok: true, lines, total: lines.reduce((sum, l) => sum + l.amount, 0) };
}

/**
 * The cart priced from the menu. An item is matched on name AND price because
 * the café lists some dishes twice at two prices.
 */
export function priceCafeOrder(menu: MenuLike, raw: unknown): Priced {
  if (!Array.isArray(raw) || raw.length > MAX_LINES) return { ok: false, error: "That order could not be read. Please try again." };
  const items = menu.flatMap((s) => s.groups.flatMap((g) => g.items));
  const lines: CartLine[] = [];
  for (const entry of raw as Array<Record<string, unknown>>) {
    const item = items.find((i) => i.name === entry?.name && i.price === Number(entry?.price));
    const qty = qtyOf(entry?.qty, MAX_QTY);
    if (!item || !qty) return { ok: false, error: "Something in your order is no longer on the menu. Please refresh and try again." };
    const same = lines.find((l) => l.name === item.name && l.price === item.price);
    if (same) return { ok: false, error: "That order could not be read. Please try again." };
    lines.push({ name: item.name, price: item.price, qty, amount: item.price * qty });
  }
  return finish(lines);
}

export function priceRequests(raw: unknown): Priced {
  if (!Array.isArray(raw) || raw.length > VILLA_REQUESTS.length) return { ok: false, error: "That request could not be read. Please try again." };
  const lines: CartLine[] = [];
  for (const entry of raw as Array<Record<string, unknown>>) {
    const option = VILLA_REQUESTS.find((r) => r.id === entry?.id);
    const qty = option ? qtyOf(entry?.qty, option.maxQty) : null;
    if (!option || !qty || lines.some((l) => l.name === option.label)) {
      return { ok: false, error: "That request could not be read. Please try again." };
    }
    lines.push({ name: option.label, price: option.price, qty, amount: option.price * qty });
  }
  return finish(lines);
}

/** One line, no control characters: safe for a WhatsApp template parameter. */
export function oneLine(raw: unknown, max: number): string {
  return String(raw ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max);
}

export function spotOf(raw: unknown): string {
  return VILLA_SPOTS.find((s) => s === raw) ?? "Villa";
}

export const rupees = (n: number): string => `₹${n.toLocaleString("en-IN")}`;

function day(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return d.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

function itemList(lines: CartLine[], showPrice: boolean): string[] {
  return lines.map((l) => `${l.qty} × ${l.name}${showPrice && l.amount ? ` (${rupees(l.amount)})` : ""}`);
}

export type VillaMessage = { kind: "cafe" | "request"; booking: StayBooking; priced: Extract<Priced, { ok: true }>; spot: string; note: string };

function guestLabel(b: StayBooking): string {
  return `${b.guestName ?? "Guest"}${b.guests ? ` (${b.guests} guest${b.guests === 1 ? "" : "s"})` : ""}`;
}

function payLine(m: VillaMessage): string {
  if (m.kind === "cafe") return `Total ${rupees(m.priced.total)}, pay Cafe Soi directly`;
  return m.priced.total ? `${rupees(m.priced.total)} to collect for extra bedding` : "No charge";
}

/**
 * The nine values of the approved rk_caretaker_alert template, reused for
 * orders so no new Meta approval is needed: headline, guest, pets, check-in,
 * check-out, "booked via" (here: where to serve), guest phone, payment, action.
 */
export function villaTemplateParams(m: VillaMessage): string[] {
  const b = m.booking;
  const action = [
    `${m.kind === "cafe" ? "Order" : "Request"}: ${itemList(m.priced.lines, true).join("; ")}.`,
    `Bring to: ${VILLA_NAME}, ${m.spot}.`,
    m.note ? `Note: ${m.note}` : "",
  ].filter(Boolean).join(" ");
  return [
    m.kind === "cafe" ? "CAFE SOI ORDER" : "GUEST REQUEST",
    guestLabel(b),
    b.pets && b.pets > 0 ? `Yes, ${b.pets}` : "No",
    day(b.checkIn),
    day(b.checkOut),
    `Villa QR, ${m.spot}`,
    b.guestPhone ?? "not known",
    payLine(m),
    action,
  ].map((p) => oneLine(p, 900));
}

/** The same order as a normal WhatsApp message, for the guest to send from their own phone. */
export function villaMessageText(m: VillaMessage): string {
  const b = m.booking;
  return [
    m.kind === "cafe" ? "Cafe Soi order" : "Request for the caretaker",
    `${VILLA_NAME}, ${m.spot}`,
    `Guest: ${guestLabel(b)}${b.guestPhone ? `, ${b.guestPhone}` : ""}`,
    "",
    ...itemList(m.priced.lines, true).map((l) => `• ${l}`),
    "",
    payLine(m),
    m.note ? `Note: ${m.note}` : "",
  ].filter((line, i, all) => line !== "" || (all[i - 1] ?? "") !== "").join("\n").trim();
}
