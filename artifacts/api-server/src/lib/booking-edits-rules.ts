/**
 * Pure rules for the booking edit history: how a recorded change reads to the owner.
 * The database trigger stores raw column values; this turns them into plain lines.
 */

export type RawChanges = Record<string, { from: unknown; to: unknown }>;
export type EditLine = { field: string; from: string; to: string };

const LABELS: Record<string, string> = {
  guest_name: "Name",
  guest_phone: "Phone",
  check_in: "Check-in",
  check_out: "Check-out",
  guests: "Guests",
  pets: "Pets",
  status: "Status",
  gross_paise: "Total",
  commission_paise: "Commission",
  tax_paise: "Tax",
  received_paise: "Received",
  note: "Note",
  reference: "Reference",
  external_ref: "Channel booking number",
  source: "Channel",
  imported_from_email: "Imported from mail",
};

const MONEY = new Set(["gross_paise", "commission_paise", "tax_paise", "received_paise"]);

/** Who made an edit, as the request said; anything else reads as the site itself. */
export const EDIT_VIA = ["console", "owner app", "Claude", "Ryan", "site"] as const;
export type EditVia = (typeof EDIT_VIA)[number];

export function editVia(raw: string | null | undefined): EditVia {
  return (EDIT_VIA as readonly string[]).includes(raw ?? "") ? (raw as EditVia) : "site";
}

function show(field: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "empty";
  if (MONEY.has(field) && typeof value === "number") return `₹${(value / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function label(field: string): string {
  return LABELS[field] ?? field.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

/** One line per changed field, in the order the form shows them. */
export function editLines(changes: RawChanges): EditLine[] {
  const order = Object.keys(LABELS);
  const rank = (f: string) => (order.includes(f) ? order.indexOf(f) : order.length);
  return Object.keys(changes)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((field) => ({ field: label(field), from: show(field, changes[field]!.from), to: show(field, changes[field]!.to) }));
}
