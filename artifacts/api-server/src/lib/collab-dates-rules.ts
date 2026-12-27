/**
 * A creator who has accepted the host's offer and asks about dates gets a real answer: whether the
 * nights they asked for are open, and open weeknights that fit the offer (Ani, 24–26 Dec 2026, was
 * told "Sourja will reply" three times). Nothing is booked or held and no code is made: the host
 * still confirms. Pure: no database, network or clock.
 */
import type { IgEvent } from "./ig-rules.ts";
import { extractStayDates } from "./collab-cmo-rules.ts";
import { isWeekendNight } from "./pricing.ts";

export type NightRange = { startDate: string; endDate: string; label?: string };

const DAY_MS = 86_400_000;
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const nightsOf = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = from; d < to; d = addDays(d, 1)) out.push(d);
  return out;
};
const inRange = (night: string, r: NightRange) => night >= r.startDate && night < r.endDate;

const DATE_ASK = /\b(dates?|which day|when can|available|availability|free on|works? (then|for you)|check.?in|any update|let me know)\b/i;
const DAY_ONLY = /\b(\d{1,2})(?:st|nd|rd|th)\b/gi;

/** The next date with this day of the month, from today (the creator wrote "28th" with no month). */
function nextDay(day: number, todayIso: string): string | null {
  if (day < 1 || day > 31) return null;
  let [y, m] = todayIso.split("-").map(Number) as [number, number];
  for (let i = 0; i < 2; i++) {
    const iso = `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (!Number.isNaN(Date.parse(`${iso}T00:00:00Z`)) && addDays(iso, 0) === iso && iso >= todayIso) return iso;
    m === 12 ? ((m = 1), (y += 1)) : (m += 1);
  }
  return null;
}

/** "12 to 14 Jan", "27th December", or with no month "28th check in and 30th check out". */
export function datesInText(text: string, todayIso: string): { from: string; to: string | null } | null {
  const withMonth = extractStayDates(text, todayIso);
  if (withMonth) return withMonth;
  const days = [...text.matchAll(DAY_ONLY)].map((m) => Number(m[1]));
  const from = days[0] !== undefined ? nextDay(days[0], todayIso) : null;
  if (!from) return null;
  const to = days[1] !== undefined ? nextDay(days[1], from) : null;
  return { from, to: to && to > from ? to : null };
}

/** The creator's newest message, if it asks about or names dates, with the newest dates they named. */
export function creatorDateAsk(events: IgEvent[], todayIso: string): { asked: { from: string; to: string | null } | null } | null {
  const inbound = events.filter((e) => e.direction === "in" && e.text && e.msgType === "text");
  const last = inbound.at(-1)?.text ?? "";
  const lastDates = datesInText(last, todayIso);
  if (!lastDates && !DATE_ASK.test(last)) return null;
  const asked = lastDates ?? [...inbound].reverse().map((e) => datesInText(e.text!, todayIso)).find(Boolean) ?? null;
  return { asked };
}

/** A live code that names fixed dates holds them for its creator; a wide window holds nothing. */
export function codeHolds(codes: Array<{ active: boolean; used: number; maxUses: number; stayFrom: string | null; stayTo: string | null; maxNights: number | null; minNights: number; label: string }>): NightRange[] {
  return codes
    .filter((c) => c.active && c.used < c.maxUses && c.stayFrom && c.stayTo)
    .filter((c) => nightsOf(c.stayFrom!, c.stayTo!).length <= (c.maxNights ?? c.minNights))
    .map((c) => ({ startDate: c.stayFrom!, endDate: c.stayTo!, label: c.label }));
}

type Calendar = { taken: NightRange[]; peaks: NightRange[]; held: NightRange[] };

/** Why one night can't be a collab night, or null when it can. */
function nightProblem(night: string, cal: Calendar): string | null {
  const peak = cal.peaks.find((p) => inRange(night, p));
  if (peak) return `falls in our ${peak.label ?? "festival"} peak`;
  if (cal.taken.some((r) => inRange(night, r)) || cal.held.some((r) => inRange(night, r))) return "is already booked";
  if (isWeekendNight(night)) return "is a Friday or Saturday night, and the offer covers Sunday to Thursday nights";
  return null;
}

/** Up to `limit` open weeknight stays of `nights` nights, from `fromIso`, within `horizonDays`. */
export function openWeeknights(fromIso: string, nights: number, cal: Calendar, limit = 3, horizonDays = 60): NightRange[] {
  const found: NightRange[] = [];
  for (let start = fromIso; found.length < limit && start <= addDays(fromIso, horizonDays); start = addDays(start, 1)) {
    const end = addDays(start, nights);
    if (found.some((f) => start < f.endDate)) continue;
    if (nightsOf(start, end).every((n) => nightProblem(n, cal) === null)) found.push({ startDate: start, endDate: end });
  }
  return found;
}

const show = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const stay = (r: NightRange) => `${show(r.startDate)} to ${show(r.endDate)}`;

/** The reply: the asked nights checked, then open weeknights, then that the host confirms. */
export function creatorDatesReply(input: { nights: number; asked: { from: string; to: string | null } | null; todayIso: string; cal: Calendar; code?: string | null }): { reply: string; askedFree: boolean | null } {
  const { nights, asked, cal } = input;
  const earliest = addDays(input.todayIso, 2);
  const options = openWeeknights(earliest, nights, cal);
  const list = options.map((o) => `• ${stay(o)}`).join("\n");
  // A creator who already has a code books the dates themselves; nobody is sending them a code.
  const confirm = input.code
    ? `Book them on our website with your code ${input.code}. Dates are confirmed only when you book.`
    : "Our host, Sourja, confirms the stay and sends your booking code.";
  if (asked) {
    const to = asked.to ?? addDays(asked.from, nights);
    const askedRange = { startDate: asked.from, endDate: to };
    if (asked.from < earliest) {
      return { askedFree: false, reply: [`${stay(askedRange)} is too soon for us to set up the stay.`, options.length ? `These weeknights are open for your ${nights}-night stay:\n${list}` : null, `Tell me which suits you. ${confirm}`].filter(Boolean).join("\n\n") };
    }
    const problem = nightsOf(asked.from, to).map((n) => ({ n, why: nightProblem(n, cal) })).find((x) => x.why);
    const lengthOk = nightsOf(asked.from, to).length === nights;
    if (!problem && lengthOk) {
      return { askedFree: true, reply: `Good news: ${stay(askedRange)} is open and fits your ${nights}-night stay. ${confirm}${input.code ? "" : " I've passed your dates on to Sourja."}` };
    }
    const why = problem ? `the night of ${show(problem.n)} ${problem.why}` : `the offer is for ${nights} nights`;
    return {
      askedFree: false,
      reply: [`Sorry, ${stay(askedRange)} doesn't work: ${why}.`, options.length ? `These weeknights are open for your ${nights}-night stay:\n${list}` : null, `Tell me which suits you. ${confirm}`].filter(Boolean).join("\n\n"),
    };
  }
  return {
    askedFree: null,
    reply: options.length
      ? `These weeknights are open for your ${nights}-night stay:\n${list}\n\nTell me which suits you, or share other weeknight dates. ${confirm}`
      : `Share the weeknight dates you have in mind and I'll check them. ${confirm}`,
  };
}
