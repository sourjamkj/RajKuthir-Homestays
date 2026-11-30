/**
 * The Cafe Soi order the guest sends from their OWN WhatsApp (owner, 30 Nov
 * 2026: the host stays out of it). Pure, so it is tested in cafe-order.test.ts.
 */

export type OrderLine = { name: string; price: number; qty: number };
export type OrderDetails = { name: string; reference: string; bungalow: string; note: string };

// shortcut: one bungalow today (owner, 30 Nov 2026); store a number per booking when more bungalows are added.
export const BUNGALOW = '148 (Raj Kuthir, Sobuj Potro)';

const rupee = (n: number) => `₹${n.toLocaleString('en-IN')}`;

export const orderTotal = (lines: OrderLine[]) => lines.reduce((sum, l) => sum + l.price * l.qty, 0);

/** Cafe Soi is open 10 am to 9 pm (CAFE_HOURS), on India time whatever the phone's clock zone. */
export function cafeOpenAt(now: Date): boolean {
  const ist = new Date(now.getTime() + 330 * 60_000);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return minutes >= 10 * 60 && minutes < 21 * 60;
}

export function orderMessage(lines: OrderLine[], details: OrderDetails): string {
  const note = details.note.trim();
  return [
    'Cafe Soi order',
    `Name: ${details.name.trim()}`,
    `Booking ID: ${details.reference.trim()}`,
    `Bungalow: ${details.bungalow.trim()}`,
    '',
    ...lines.map((l) => `• ${l.qty} × ${l.name} – ${rupee(l.price * l.qty)}`),
    '',
    `Total: ${rupee(orderTotal(lines))}`,
    ...(note ? [`Note: ${note}`] : []),
  ].join('\n');
}

/** wa.me link that opens the guest's WhatsApp with the order typed in, addressed to the café. */
export function orderLink(cafePhone: string, lines: OrderLine[], details: OrderDetails): string {
  const digits = cafePhone.replace(/\D/g, '');
  return `https://wa.me/${digits}?text=${encodeURIComponent(orderMessage(lines, details))}`;
}
