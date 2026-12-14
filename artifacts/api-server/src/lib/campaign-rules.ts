/**
 * WhatsApp campaigns, the pure part: who may receive one, what each guest's
 * message says, and when sending is allowed.
 *
 * A campaign goes only to guests the owner has marked as agreed to offers
 * (with the date recorded), never to anyone who opted out or sent STOP,
 * never to staff and never to a guest who booked through an OTA. Nothing is
 * sent until the owner presses Send on that campaign.
 */

/** The params value that stands for each guest's own first name. */
export const FIRST_NAME = "{first_name}";

const OTA_SOURCES = new Set(["bookingCom", "airbnb", "makeMyTrip", "agoda", "goibibo", "ota"]);
const STAFF = new Set(["caretaker", "management"]);

export type AudienceContact = {
  phone: string;
  name: string | null;
  marketingOptOut: boolean;
  marketingConsentAt: string | null;
  marketingConsentSource: string | null;
  category?: string | null;
  /** Where this guest's bookings came from (booking source codes). */
  bookingSources: string[];
};

export type AudienceRow = { phone: string; firstName: string };

export type Audience = {
  recipients: AudienceRow[];
  left: { noRecordedYes: number; optedOut: number; ota: number; staff: number };
};

export function firstName(name: string | null | undefined): string {
  const first = (name ?? "").trim().split(/\s+/)[0] ?? "";
  return first.length >= 2 && /\p{L}/u.test(first) ? first : "there";
}

export function campaignAudience(contacts: readonly AudienceContact[]): Audience {
  const left = { noRecordedYes: 0, optedOut: 0, ota: 0, staff: 0 };
  const recipients: AudienceRow[] = [];
  const seen = new Set<string>();
  for (const c of contacts) {
    if (seen.has(c.phone)) continue;
    seen.add(c.phone);
    if (c.category && STAFF.has(c.category)) left.staff += 1;
    else if (c.marketingOptOut) left.optedOut += 1;
    else if (!c.marketingConsentAt || c.marketingConsentSource !== "owner") left.noRecordedYes += 1;
    else if (c.bookingSources.some((s) => OTA_SOURCES.has(s))) left.ota += 1;
    else recipients.push({ phone: c.phone, firstName: firstName(c.name) });
  }
  return { recipients, left };
}

/** Number of {{n}} placeholders in a Meta template body: the highest n. */
export function placeholderCount(body: string): number {
  let max = 0;
  for (const m of body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)) max = Math.max(max, Number(m[1]));
  return max;
}

export type CampaignInput = { name: string; templateName: string; languageCode: string; body: string; params: string[] };

export function parseCampaignInput(raw: unknown): { ok: true; value: CampaignInput } | { ok: false; error: string } {
  const r = (raw ?? {}) as Record<string, unknown>;
  const name = typeof r.name === "string" ? r.name.trim().slice(0, 80) : "";
  const templateName = typeof r.templateName === "string" ? r.templateName.trim() : "";
  const languageCode = typeof r.languageCode === "string" && /^[a-z]{2}(_[A-Z]{2})?$/.test(r.languageCode.trim()) ? r.languageCode.trim() : "en";
  const body = typeof r.body === "string" ? r.body.trim().slice(0, 1024) : "";
  const params = Array.isArray(r.params) ? r.params.map((p) => String(p).trim().slice(0, 200)) : [];
  if (!name) return { ok: false, error: "Give the campaign a name." };
  if (!/^[a-z0-9_]{1,64}$/.test(templateName)) return { ok: false, error: "Enter the template name exactly as Meta shows it (lower case, numbers and _)." };
  if (!body) return { ok: false, error: "Paste the template's message text as Meta approved it." };
  const count = placeholderCount(body);
  if (params.length !== count) return { ok: false, error: `The message has ${count} blank${count === 1 ? "" : "s"} ({{1}} and so on); fill in each one.` };
  if (params.some((p) => !p)) return { ok: false, error: "Fill in every blank. Meta refuses a message with an empty one." };
  return { ok: true, value: { name, templateName, languageCode, body, params } };
}

/** The params one guest receives: the first-name marker becomes their name. */
export function paramsFor(params: readonly string[], guestFirstName: string): string[] {
  return params.map((p) => (p === FIRST_NAME ? guestFirstName : p));
}

/** The message one guest reads, for the preview and the inbox copy. */
export function renderBody(body: string, params: readonly string[]): string {
  return body.replace(/\{\{\s*(\d+)\s*\}\}/g, (whole, n) => params[Number(n) - 1] ?? whole);
}

const IST_OFFSET_MS = 330 * 60_000;

/** Offers go out only between 9 am and 9 pm India time. */
export function inSendingHours(at: Date): boolean {
  const hour = new Date(at.getTime() + IST_OFFSET_MS).getUTCHours();
  return hour >= 9 && hour < 21;
}
