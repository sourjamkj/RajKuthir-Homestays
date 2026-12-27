import { eq } from "drizzle-orm";
import { db, appSettings, GUEST_INFO_KEY } from "@workspace/db";

import { posterWifi } from "./poster-wifi";
import { POSTER_WIFI_SSID, withPosterWifi } from "./stay-pack-rules";

/**
 * The arrival pack a guest sees on /welcome.
 *
 * Everything here is owner-edited from the admin console and stored as one
 * JSON document in app_settings. Nothing in this file may ever be served on a
 * public route: `getGuestInfo` is only called after a booking reference has
 * been matched to a stay that has not ended.
 */

export type GuestContact = {
  /** What this person does — "Caretaker", "Plumber", "Toto / local transport". */
  label: string;
  name: string;
  phone: string;
};

export type GuestInfo = {
  wifiSsid: string;
  wifiPassword: string;
  /** Free text: directions, landmarks, gate, parking, check-in notes. */
  arrival: string;
  contacts: GuestContact[];
};

export const EMPTY_GUEST_INFO: GuestInfo = {
  wifiSsid: POSTER_WIFI_SSID,
  wifiPassword: "",
  arrival: "",
  contacts: [],
};

const MAX_CONTACTS = 12;
const MAX_TEXT = 4000;

function str(value: unknown, limit = 200): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

/**
 * Coerces whatever is in the database — or whatever the admin form posted —
 * into a valid GuestInfo. Bad entries are dropped rather than rejected: a
 * half-filled contact should not stop the owner saving a new Wi-Fi password.
 */
export function parseGuestInfo(raw: unknown): GuestInfo {
  const source =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};

  const contactsRaw = Array.isArray(source.contacts) ? source.contacts : [];
  const contacts: GuestContact[] = [];

  for (const entry of contactsRaw.slice(0, MAX_CONTACTS)) {
    const item =
      entry && typeof entry === "object"
        ? (entry as Record<string, unknown>)
        : {};

    const contact: GuestContact = {
      label: str(item.label, 60),
      name: str(item.name, 80),
      phone: str(item.phone, 40),
    };

    // A contact with no number is not a contact.
    if (contact.phone) contacts.push(contact);
  }

  return {
    // Blank means the poster's network, so the console, /welcome and the stay page all show the same name.
    wifiSsid: str(source.wifiSsid, 120) || POSTER_WIFI_SSID,
    wifiPassword: str(source.wifiPassword, 120),
    arrival: str(source.arrival, MAX_TEXT),
    contacts,
  };
}

export async function getGuestInfo(): Promise<GuestInfo> {
  const [row] = await db
    .select()
    .from(appSettings)
    .where(eq(appSettings.key, GUEST_INFO_KEY));

  if (!row?.value) return { ...EMPTY_GUEST_INFO };

  try {
    return parseGuestInfo(JSON.parse(row.value));
  } catch {
    // A corrupt blob should degrade to an empty pack, not take the route down.
    return { ...EMPTY_GUEST_INFO };
  }
}

export async function setGuestInfo(raw: unknown): Promise<GuestInfo> {
  const info = parseGuestInfo(raw);

  await db
    .insert(appSettings)
    .values({
      key: GUEST_INFO_KEY,
      value: JSON.stringify(info),
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { value: JSON.stringify(info), updatedAt: new Date() },
    });

  return info;
}

const WIFI_SEEDED_KEY = "guest_info.wifi_seeded";

/**
 * Fills an empty Wi-Fi password from the arrival poster's QR, once ever (owner, 27 Dec 2026), so the Arrival pack
 * is the one place the Wi-Fi comes from. The marker is what stops a password he later clears from coming back.
 */
export async function seedWifiFromPosterOnce(read = posterWifi): Promise<"filled" | "kept" | "done before" | "no poster"> {
  const poster = await read();
  if (!poster) return "no poster"; // not marked: a readable poster can still seed it on a later start
  return db.transaction(async (tx) => {
    const marked = await tx.insert(appSettings).values({ key: WIFI_SEEDED_KEY, value: "1" }).onConflictDoNothing().returning();
    if (!marked.length) return "done before";
    // Locked, so a save from the console at the same moment is never overwritten.
    await tx.insert(appSettings).values({ key: GUEST_INFO_KEY, value: JSON.stringify(EMPTY_GUEST_INFO) }).onConflictDoNothing();
    const [row] = await tx.select().from(appSettings).where(eq(appSettings.key, GUEST_INFO_KEY)).for("update");
    const saved = parseGuestInfo(row?.value ? JSON.parse(row.value) : null);
    const info = withPosterWifi(saved, poster);
    if (info === saved) return "kept";
    await tx.update(appSettings).set({ value: JSON.stringify(info), updatedAt: new Date() }).where(eq(appSettings.key, GUEST_INFO_KEY));
    return "filled";
  });
}

/** True when there is enough here to be worth showing a guest. The network name alone is always there, so it doesn't count. */
export function hasGuestInfo(info: GuestInfo): boolean {
  return Boolean(
    info.wifiPassword || info.arrival || info.contacts.length,
  );
}
