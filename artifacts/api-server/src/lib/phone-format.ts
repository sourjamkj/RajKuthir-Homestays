/**
 * The number as typed on the pre-arrival form, in a shape WhatsApp accepts.
 * The form takes Indian mobiles with or without +91, and the odd foreign
 * number with its own country code; a bare ten digits is assumed Indian.
 */
export function whatsappReadyPhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith("0")) return `+91${digits.slice(1)}`;
  if (digits.length >= 11 && digits.length <= 15) return `+${digits}`;
  return null;
}

/**
 * The shapes a guest row's `phone` may have been stored in under this number.
 *
 * `guests.phone` is written as the last ten digits by the onboarding form, but
 * bookings imported from an OTA carry the number as the channel sent it —
 * `+91 98765 43210`, `919876543210`, sometimes with a leading zero. Looking a
 * guest up by the booking's raw string therefore misses a guest who is very
 * much there, which is what made an admin upload answer "Guest not found".
 */
export function guestLookupPhones(raw: string | null | undefined): string[] {
  const text = String(raw ?? "").trim();
  const digits = text.replace(/\D/g, "");
  if (digits.length < 10) return [];
  const last10 = digits.slice(-10);
  const variants = new Set<string>([last10, digits, text]);
  if (digits.length === 10) variants.add(`+91${digits}`);
  if (digits.length === 11 && digits.startsWith("0")) variants.add(`+91${digits.slice(1)}`);
  return [...variants].filter(Boolean);
}
