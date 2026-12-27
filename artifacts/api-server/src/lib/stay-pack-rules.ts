/**
 * What a staying guest sees on the deposit page once the deposit is paid (owner, 22 Dec 2026: "every detail
 * that is needed for any guest staying", the house rules, the poster details, a direct WhatsApp to the host).
 * Facts come from the owner's own posters (assets/arrival-pack.pdf, assets/house-rules.pdf) and Hermes's
 * SOUL.md. The console's Arrival pack wins where it has something: its Wi-Fi, contacts and notes.
 * Pure: no DB, no network. Shown only to an in-house guest with the deposit paid (routes/deposit.ts).
 */
import type { GuestContact, GuestInfo } from "./guest-info-repo";
import { extraGuestNote } from "./party.ts";

const SITE = "https://rajkuthirhomestays.casa";

/** The arrival-pack poster's network name; the password is in the console's Arrival pack only. */
export const POSTER_WIFI_SSID = "MKJ-NETWORK";

/** The arrival-pack poster's numbers besides the host and caretaker. */
const POSTER_CONTACTS: GuestContact[] = [
  { label: "Electrician (power / electrical issues)", name: "Amit", phone: "+91 99325 18624" },
  { label: "Plumber (water / bathroom issues)", name: "Khairul", phone: "+91 89674 92062" },
  { label: "Café (snacks & beverages)", name: "Pradip Das", phone: "+91 98308 36670" },
  { label: "Local transport / Toto (travel & pick-up)", name: "", phone: "+91 70291 96925" },
  { label: "Grocery order (Shyam Stores, daily essentials)", name: "", phone: "+91 70291 96925" },
];

/** The caretaker's hours (owner, 22 Dec 2026: "caretaker not available post 6PM..so plan accordingly"). */
export const CARETAKER_UNTIL = "6 PM";

export const HELPLINES = "All emergencies 112 · Police 100 · Fire 101 · Ambulance 102 · Women 1091";

/** The house-rules poster, in its own words and charges, plus the owner's later additions. */
export const HOUSE_RULES: Array<{ title: string; text: string; charge?: string }> = [
  { title: "Check-in / check-out", text: "Check-in 12:00 PM · Check-out 11:00 AM. Valid photo ID mandatory. Early/late timing needs prior approval from the owner.", charge: "Without approval: ₹500/hr" },
  { title: "Guest count", text: `Occupancy must match your booking. Bringing more people? Tell us before they arrive and we add them. ${extraGuestNote()}.`, charge: "Guests not declared: ₹1,000/person/night" },
  { title: "Smoking, allowed with care", text: "Ashtrays provided, please use them. No stubbing on floors, furniture, railings or grass mat.", charge: "Burn marks: ₹500–₹2,000" },
  { title: "Alcohol & parties, enjoy!", text: "Speakers & lights are yours to enjoy. Handle gently; keep music low after 10 PM.", charge: "Damage: repair cost (min ₹1,000)" },
  { title: "Pets, warmly welcome", text: "Please ensure pets don't damage furniture, linen, hammock or grass mat. Clean up after them.", charge: "Damage/soiling: from ₹1,000" },
  { title: "Hammock / swing", text: "Mind the weight limit. No overloading, rough swinging or standing on it.", charge: "Misuse: ₹1,500–₹3,000" },
  { title: "Patio grass mat", text: "Keep it clean & dry. No dragging furniture, spills or cigarette burns.", charge: "Damage/stains: ₹1,000–₹2,000" },
  { title: "Decorative lights", text: "For ambience only. Please don't pull, hang from, or relocate them.", charge: "Damage: ₹500–₹1,500" },
  { title: "Sofa & upholstery", text: "No shoes, food stains, or jumping on the sofa. Keep it clean and dry.", charge: "Stains/damage: ₹1,000–₹3,000" },
  { title: "TV & remotes", text: "Handle TV & remotes gently. Do not reset settings or misplace remotes.", charge: "Loss/damage: ₹500–₹5,000" },
  { title: "All-Outs & electricals", text: "Switch off All-Outs, fans, lights & AC when leaving. Do not tamper with wiring or sockets.", charge: "Damage: from ₹500" },
  { title: "Bathroom fixtures", text: "Use taps, shower, geyser & flush with care. Do not flush wipes or foreign objects.", charge: "Damage/blockage: ₹1,000–₹3,000" },
  { title: "Cleanliness", text: "Leave patio, common areas & kitchen reasonably clean.", charge: "Excess mess: ₹500" },
  { title: "Keys & access", text: "Report any lost keys or access cards immediately.", charge: "Replacement: ₹500 each" },
  { title: "Room heater", text: "Heater charges apply per day.", charge: "₹400 per day" }, // owner, 22 Dec 2026
  {
    title: "Heavy appliances (16A)",
    text: "Please use geysers, induction, microwave, fridge, AC and room heaters in moderation, and avoid running several at once. Prolonged or simultaneous misuse can cause serious electrical damage.",
    charge: "Damage attracts a heavy penalty, charged as per the rates above, from the deposit",
  }, // owner, 22 Dec 2026
];

export const NOTICES = [
  "All amenities are counted & inspected before check-out. Damages are charged as per the rates above, from the ₹2,500 deposit.",
  "Zero tolerance for neighbour complaints: please maintain peace & decorum at all times. Any complaint from other bungalow owners may result in heavy penalty, immediate eviction, or both, with no refund.",
  `The caretaker is available until ${CARETAKER_UNTIL}. After that, please message the host, so plan anything you need from her before then.`,
  "In any emergency, contact the caretaker or owner immediately, or dial 112.",
];

/** The text a phone camera reads to join a Wi-Fi network (the WIFI: URI scheme; \ ; , : " escaped). */
export function wifiQrText(ssid: string, password: string): string {
  const esc = (v: string) => v.replace(/([\\;,:"])/g, "\\$1");
  return `WIFI:T:WPA;S:${esc(ssid)};P:${esc(password)};;`;
}

export type PosterWifi = Pick<GuestInfo, "wifiSsid" | "wifiPassword">;

/** The reverse of wifiQrText: the network and password in a Wi-Fi QR's text, or null when it isn't one. */
export function parseWifiQr(text: string): PosterWifi | null {
  if (!text.startsWith("WIFI:")) return null;
  const field = (key: string) => text.slice(5).match(new RegExp(`(?:^|;)${key}:((?:\\\\.|[^;\\\\])*)`))?.[1]?.replace(/\\(.)/g, "$1") ?? "";
  const wifi = { wifiSsid: field("S"), wifiPassword: field("P") };
  return wifi.wifiSsid && wifi.wifiPassword ? wifi : null;
}

/** The one-time seed: fills an empty password from the poster, unless the owner saved another network name (the poster is then out of date). */
export function withPosterWifi(info: GuestInfo, poster: PosterWifi | null): GuestInfo {
  if (info.wifiPassword || !poster || (info.wifiSsid && info.wifiSsid !== poster.wifiSsid)) return info;
  return { ...info, ...poster };
}

/** The owner's alert when a staying guest opens the page and no Wi-Fi password is saved: once a day (IST) per stay, not per page load. */
export function wifiMissingAlert(
  stay: { bookingId: string; guestName: string | null; reference: string | null },
  today: string,
): { title: string; body: string; dedupeKey: string } {
  const who = (stay.guestName ?? "").trim() || "A staying guest";
  return {
    title: "Your guest can't see the Wi-Fi password",
    body: `${who}${stay.reference ? ` (${stay.reference})` : ""} opened the stay page, but no Wi-Fi password is saved. Save it in the console's Arrival pack and the page shows it at once.`,
    dedupeKey: `wifi-missing:${stay.bookingId}:${today}`,
  };
}

export type StayPack = {
  wifiSsid: string;
  /** Empty until the owner saves it in the console's Arrival pack. */
  wifiPassword: string;
  contacts: GuestContact[];
  /** The Arrival pack's own notes (directions, gate, parking), if any. */
  arrival: string;
  hostWhatsappUrl: string;
  checkIn: string;
  checkOut: string;
  mapsUrl: string;
  cafe: { name: string; hours: string; menuUrl: string; orderUrl: string };
  helplines: string;
  houseRules: typeof HOUSE_RULES;
  houseRulesUrl: string;
  notices: string[];
  caretakerUntil: string;
  /** SVG of the join-Wi-Fi QR, made by the route when a password is saved. */
  wifiQrSvg: string | null;
};

export function stayPack(info: GuestInfo, phones: { host: string; caretaker: string }): StayPack {
  const digits = phones.host.replace(/\D/g, "");
  return {
    wifiSsid: info.wifiSsid,
    wifiPassword: info.wifiPassword,
    contacts: info.contacts.length
      ? info.contacts
      : [
          { label: "Owner / host", name: "Sourja Mukherjee", phone: phones.host },
          { label: "Caretaker (on-site assistance)", name: "Sushrita", phone: phones.caretaker },
          ...POSTER_CONTACTS,
        ],
    arrival: info.arrival,
    hostWhatsappUrl: `https://wa.me/${digits.length === 10 ? `91${digits}` : digits}`,
    checkIn: "12:00 PM",
    checkOut: "11:00 AM",
    mapsUrl: "https://maps.app.goo.gl/aEdaJaaeEy1DZ8Ps8",
    cafe: { name: "Cafe Soi", hours: "10 am to 9 pm", menuUrl: `${SITE}/cafe-soi-shantiniketan`, orderUrl: `${SITE}/order` },
    helplines: HELPLINES,
    houseRules: HOUSE_RULES,
    houseRulesUrl: `${SITE}/house-rules`,
    notices: NOTICES,
    caretakerUntil: CARETAKER_UNTIL,
    wifiQrSvg: null,
  };
}
