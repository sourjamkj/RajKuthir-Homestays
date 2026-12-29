/**
 * Pure rules for the Front desk: one row per person, whichever way they reached us (website enquiry,
 * WhatsApp, Instagram, a booking from any site), plus who is coming and going this week.
 * Built from rows the repo reads; no DB, no network.
 */

import type { NeedsYouItem } from "./needs-you-rules.ts";

export type DeskGuest = {
  contactKey: string;
  phone: string | null;
  whatsappPhone: string | null;
  igsid: string | null;
  igHandle: string | null;
  fullName: string | null;
  category: string;
  sources: string[];
  lastSeenAt: string | null;
};

export type DeskStay = {
  id: string;
  reference: string | null;
  name: string | null;
  phone: string | null;
  source: string;
  checkIn: string;
  checkOut: string;
  guests: number | null;
  /** Guests with a verified ID, however many files each sent. */
  verifiedDocs: number;
  depositPaid: boolean;
};

export type DeskChat = {
  channel: "whatsapp" | "instagram";
  /** WhatsApp: the phone in any shape. Instagram: the igsid. */
  id: string;
  name: string | null;
  lastText: string | null;
  lastAt: string;
  /** The guest wrote the last message, so the chat waits on us. */
  fromGuest: boolean;
};

/** A checked-out stay from the last 90 days and its Google review ask. */
export type DeskReviewStay = {
  id: string;
  name: string | null;
  phone: string | null;
  checkOut: string;
  /** A Google review was matched to this stay. */
  reviewed: boolean;
  /** The stay's review_request row, if any. */
  askStatus: string | null;
  askSentAt: string | null;
  askDelivery: string | null;
};

export type DeskInput = {
  today: string;
  now: string;
  guests: DeskGuest[];
  stays: DeskStay[];
  chats: DeskChat[];
  needsYou: NeedsYouItem[];
  staffPhones: ReadonlyArray<string>;
  reviewStays?: DeskReviewStay[];
};

export type DeskStage = "enquiry" | "quoted" | "arriving" | "staying" | "past" | "collab" | "other";
export type DeskGroup = "now" | "week" | "older";
export type DeskFilter = "needs_you" | "enquiries" | "quoted" | "arriving" | "staying" | "past" | "review_pending" | "all";
export type DeskTone = "bad" | "warn" | null;

export type DeskPerson = {
  key: string;
  name: string;
  /** 91 + 10 digits, ready for the WhatsApp inbox. */
  phone: string | null;
  igsid: string | null;
  igHandle: string | null;
  channels: string[];
  stage: DeskStage;
  group: DeskGroup;
  line: string;
  tone: DeskTone;
  at: string | null;
  waiting: boolean;
  needs: NeedsYouItem[];
  stayId: string | null;
  /** Checked out with no Google review yet: where the ask stands. Null when reviewed or not checked out. */
  review: string | null;
};

export type DeskMovement = {
  day: string;
  kind: "arriving" | "leaving" | "staying";
  name: string;
  personKey: string;
  note: string;
  tone: DeskTone;
};

export type DeskView = {
  movements: DeskMovement[];
  people: DeskPerson[];
  /** Things that need the owner but belong to nobody we know, like a payment with no phone. */
  loose: NeedsYouItem[];
  counts: Record<DeskFilter, number>;
};

const SOURCE_NAMES: Record<string, string> = {
  direct: "Website",
  website: "Website",
  airbnb: "Airbnb",
  bookingCom: "Booking.com",
  makeMyTrip: "MakeMyTrip",
  manual: "Walk-in",
  whatsapp: "WhatsApp",
  instagram: "Instagram",
};

const DAY_MS = 86_400_000;

/** Last 10 digits: the one key every table agrees on. */
export function phoneKey(raw: string | null | undefined): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : null;
}

const waPhone = (key: string | null) => (key ? `91${key}` : null);

function dayDiff(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/** "today", "tomorrow", or "Fri 19 Dec". */
export function dayName(today: string, day: string): string {
  const diff = dayDiff(today, day);
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  return new Date(`${day}T00:00:00Z`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

function clip(text: string, max = 90): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function stageFromCategory(category: string): DeskStage {
  switch (category) {
    case "quoted_hold":
      return "quoted";
    case "active_lead":
      return "enquiry";
    case "creator_collab":
      return "collab";
    case "upcoming":
      return "arriving";
    case "repeat_vip":
    case "past_guest":
    case "cancelled_only":
      return "past";
    default:
      return "other";
  }
}

function stayNote(today: string, stay: DeskStay): { note: string; tone: DeskTone } {
  if (stay.checkIn < today && stay.checkOut > today) {
    return { note: `Staying, leaves ${dayName(today, stay.checkOut)} at 11 am`, tone: null };
  }
  if (stay.checkOut === today) return { note: "Leaves today at 11 am", tone: null };
  const idsMissing = stay.guests != null && stay.verifiedDocs < stay.guests;
  if (stay.checkIn === today && !stay.depositPaid) return { note: "Arrives today, deposit not paid", tone: "warn" };
  if (idsMissing && dayDiff(today, stay.checkIn) <= 3) return { note: `Arrives ${dayName(today, stay.checkIn)}, IDs not all in`, tone: "warn" };
  return { note: `Arrives ${dayName(today, stay.checkIn)}, all set so far`, tone: null };
}

type Draft = {
  key: string;
  name: string | null;
  phoneKey: string | null;
  igsid: string | null;
  igHandle: string | null;
  channels: Set<string>;
  category: string;
  at: string | null;
  chat: DeskChat | null;
  stay: DeskStay | null;
  needs: NeedsYouItem[];
  review: string | null;
};

/** Where a stay's review ask stands, for the Review pending filter. */
export function reviewNote(today: string, stay: DeskReviewStay): string {
  const left = `Left ${dayName(today, stay.checkOut)}`;
  const sent = stay.askSentAt ? dayName(today, stay.askSentAt.slice(0, 10)) : null;
  if (sent && stay.askDelivery === "failed") return `${left} · review asked ${sent}, not delivered`;
  if (sent) return `${left} · review asked ${sent}, no review yet`;
  if (stay.askStatus === "pending" || stay.askStatus === "draft") return `${left} · review ask queued`;
  return `${left} · review not asked yet`;
}

const later = (a: string | null, b: string | null) => (!a ? b : !b ? a : a >= b ? a : b);

export function buildDesk(input: DeskInput): DeskView {
  const { today } = input;
  const staff = new Set(input.staffPhones.map(phoneKey).filter((k): k is string => Boolean(k)));
  const drafts: Draft[] = [];
  const byPhone = new Map<string, Draft>();
  const byIg = new Map<string, Draft>();

  const add = (d: Draft) => {
    drafts.push(d);
    if (d.phoneKey) byPhone.set(d.phoneKey, d);
    if (d.igsid) byIg.set(d.igsid, d);
    return d;
  };

  for (const g of input.guests) {
    if (g.category === "caretaker" || g.category === "management") continue;
    const pk = phoneKey(g.whatsappPhone ?? g.phone);
    if (pk && staff.has(pk)) continue;
    if ((pk && byPhone.has(pk)) || (g.igsid && byIg.has(g.igsid))) continue;
    add({
      key: g.contactKey,
      name: g.fullName,
      phoneKey: pk,
      igsid: g.igsid,
      igHandle: g.igHandle,
      channels: new Set(g.sources.map((s) => SOURCE_NAMES[s] ?? s)),
      category: g.category,
      at: g.lastSeenAt,
      chat: null,
      stay: null,
      needs: [],
      review: null,
    });
  }

  for (const chat of input.chats) {
    const isWa = chat.channel === "whatsapp";
    const pk = isWa ? phoneKey(chat.id) : null;
    if (pk && staff.has(pk)) continue;
    const found = isWa ? (pk ? byPhone.get(pk) : undefined) : byIg.get(chat.id);
    const d =
      found ??
      add({
        key: isWa ? `wa:${pk ?? chat.id}` : `ig:${chat.id}`,
        name: chat.name,
        phoneKey: pk,
        igsid: isWa ? null : chat.id,
        igHandle: null,
        channels: new Set(),
        category: "general",
        at: null,
        chat: null,
        stay: null,
        needs: [],
        review: null,
      });
    d.channels.add(isWa ? "WhatsApp" : "Instagram");
    d.name ??= chat.name;
    d.at = later(d.at, chat.lastAt);
    if (!d.chat || chat.lastAt > d.chat.lastAt) d.chat = chat;
  }

  // Current and coming stays beat past ones: a person shows where they are now.
  const stays = [...input.stays].sort((a, b) => a.checkIn.localeCompare(b.checkIn));
  for (const stay of stays) {
    if (stay.checkOut < today) continue;
    const pk = phoneKey(stay.phone);
    if (pk && staff.has(pk)) continue;
    const d =
      (pk ? byPhone.get(pk) : undefined) ??
      add({
        key: `stay:${stay.id}`,
        name: stay.name,
        phoneKey: pk,
        igsid: null,
        igHandle: null,
        channels: new Set(),
        category: "upcoming",
        at: null,
        chat: null,
        stay: null,
        needs: [],
        review: null,
      });
    d.channels.add(SOURCE_NAMES[stay.source] ?? stay.source);
    d.name ??= stay.name;
    d.stay ??= stay;
  }

  // Review pending: the latest checked-out stay per person, unless any of their stays got a Google review.
  const reviewed = new Set<string>();
  const latest = new Map<string, DeskReviewStay>();
  for (const stay of input.reviewStays ?? []) {
    const pk = phoneKey(stay.phone);
    if (!pk || staff.has(pk) || stay.checkOut > today) continue;
    if (stay.reviewed) reviewed.add(pk);
    const seen = latest.get(pk);
    if (!seen || stay.checkOut > seen.checkOut) latest.set(pk, stay);
  }
  for (const [pk, stay] of latest) {
    if (reviewed.has(pk)) continue;
    const d =
      byPhone.get(pk) ??
      add({
        key: `stay:${stay.id}`,
        name: stay.name,
        phoneKey: pk,
        igsid: null,
        igHandle: null,
        channels: new Set(),
        category: "past_guest",
        at: null,
        chat: null,
        stay: null,
        needs: [],
        review: null,
      });
    d.review = reviewNote(today, stay);
  }

  const loose: NeedsYouItem[] = [];
  for (const item of input.needsYou) {
    const pk = phoneKey(item.phone);
    if (pk && staff.has(pk)) continue;
    const d = pk ? byPhone.get(pk) : undefined;
    if (d) d.needs.push(item);
    else loose.push(item);
  }

  const nowMs = Date.parse(input.now);
  const people: DeskPerson[] = drafts.map((d) => {
    let stage = stageFromCategory(d.category);
    // Someone leaving today is still in the house until 11 am; someone arriving today is still arriving.
    if (d.stay) stage = d.stay.checkIn >= today ? "arriving" : "staying";
    if (stage === "other" && d.chat) stage = "enquiry";

    const waiting = Boolean(d.chat?.fromGuest);
    let line: string;
    let tone: DeskTone = null;
    const first = d.needs[0];
    if (first) {
      line = first.detail ? `${first.title}. ${first.detail}` : first.title;
      tone = first.kind === "failed_message" ? "bad" : "warn";
    } else if (waiting && d.chat?.lastText) {
      line = `“${clip(d.chat.lastText)}”`;
    } else if (d.stay) {
      ({ note: line, tone } = stayNote(today, d.stay));
    } else if (d.chat?.lastText) {
      line = clip(d.chat.lastText);
    } else {
      line = stage === "past" ? "Stayed with us before" : stage === "quoted" ? "Quoted, not booked yet" : "No messages yet";
    }

    const atMs = d.at ? Date.parse(d.at) : NaN;
    const recentWait = waiting && Number.isFinite(atMs) && nowMs - atMs <= 3 * DAY_MS;
    const group: DeskGroup =
      d.needs.length > 0 || recentWait ? "now" : Number.isFinite(atMs) && nowMs - atMs <= 7 * DAY_MS ? "week" : "older";

    return {
      key: d.key,
      name: d.name?.trim() || d.igHandle || (d.phoneKey ? `+91 ${d.phoneKey}` : "Guest"),
      phone: waPhone(d.phoneKey),
      igsid: d.igsid,
      igHandle: d.igHandle,
      channels: [...d.channels],
      stage,
      group,
      line,
      tone,
      at: d.at,
      waiting,
      needs: d.needs,
      stayId: d.stay?.id ?? null,
      review: d.review,
    };
  });

  const groupRank: Record<DeskGroup, number> = { now: 0, week: 1, older: 2 };
  const toneRank = (t: DeskTone) => (t === "bad" ? 0 : t === "warn" ? 1 : 2);
  people.sort(
    (a, b) =>
      groupRank[a.group] - groupRank[b.group] ||
      (a.group === "now" ? toneRank(a.tone) - toneRank(b.tone) : 0) ||
      (b.at ?? "").localeCompare(a.at ?? ""),
  );

  const movements: DeskMovement[] = [];
  const personByStay = new Map(people.filter((p) => p.stayId).map((p) => [p.stayId!, p]));
  for (const stay of stays) {
    const person = personByStay.get(stay.id);
    if (!person) continue;
    const inWeek = (day: string) => dayDiff(today, day) >= 0 && dayDiff(today, day) <= 6;
    const { note, tone } = stayNote(today, stay);
    if (stay.checkIn < today && stay.checkOut > today) {
      movements.push({ day: today, kind: "staying", name: person.name, personKey: person.key, note, tone });
    } else if (stay.checkOut === today) {
      movements.push({ day: today, kind: "leaving", name: person.name, personKey: person.key, note, tone });
    } else if (inWeek(stay.checkIn)) {
      movements.push({ day: stay.checkIn, kind: "arriving", name: person.name, personKey: person.key, note, tone });
    }
  }
  movements.sort((a, b) => a.day.localeCompare(b.day) || a.name.localeCompare(b.name));

  const counts: Record<DeskFilter, number> = {
    needs_you: people.filter((p) => p.group === "now").length + (loose.length ? 1 : 0),
    enquiries: people.filter((p) => p.stage === "enquiry").length,
    quoted: people.filter((p) => p.stage === "quoted").length,
    arriving: people.filter((p) => p.stage === "arriving").length,
    staying: people.filter((p) => p.stage === "staying").length,
    past: people.filter((p) => p.stage === "past").length,
    review_pending: people.filter((p) => p.review).length,
    all: people.length,
  };

  return { movements, people, loose, counts };
}

export function matchesDeskFilter(person: DeskPerson, filter: DeskFilter): boolean {
  switch (filter) {
    case "needs_you":
      return person.group === "now";
    case "enquiries":
      return person.stage === "enquiry";
    case "quoted":
      return person.stage === "quoted";
    case "arriving":
      return person.stage === "arriving";
    case "staying":
      return person.stage === "staying";
    case "past":
      return person.stage === "past";
    case "review_pending":
      return person.review !== null;
    default:
      return true;
  }
}
