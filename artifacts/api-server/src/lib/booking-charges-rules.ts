/** Extra charges the owner adds to a stay from the console: each one a named line on the confirmation and invoice. */

// shortcut: the one-page PDF has room for this many lines above the balance QR; paginate if ever more are needed.
export const MAX_CHARGES = 6;
const MAX_RUPEES = 100_000;

export type ChargeInput = { label: string; amountPaise: number };

export function parseCharge(body: unknown): { ok: true; value: ChargeInput } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const label = typeof b.label === "string" ? b.label.replace(/\s+/g, " ").trim() : "";
  if (!label) return { ok: false, error: "Say what the charge is for." };
  if (label.length > 60) return { ok: false, error: "Keep the description within 60 characters." };
  const rupees = b.amountRupees;
  if (typeof rupees !== "number" || !Number.isInteger(rupees) || rupees <= 0 || rupees > MAX_RUPEES) {
    return { ok: false, error: "Enter the amount in whole rupees, up to 1,00,000." };
  }
  return { ok: true, value: { label, amountPaise: rupees * 100 } };
}
