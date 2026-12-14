import {
  eventEnabled,
  inQuietHours,
  resolveAlertEmail,
  resolveAutoreply,
  resolveManualUpi,
  resolveHermesNemotron,
  resolveHermesAutoConvert,
  resolveHermesCollab,
  resolveHermesCollabOffer,
  resolveWaTakeoverHold,
  resolveCollabCeilings,
  resolveInstagram,
  resolveHermesInstagram,
  resolveHermesInstagramClaudeFailover,
  resolveHermesInstagramShared,
  resolveHermesCaseFile,
  resolveHermesGuestThreads,
  resolveHermesGeminiFirst,
  resolveHermesPower,
  resolveCaretakerName,
  resolveCaretakerWhatsapp,
  resolveOwnerSignature,
  resolveOwnerWhatsapp,
  resolveWhatsappMode,
  resolveAutoSend,
  type CollabCeilings,
  type NvidiaKeyStatus,
  type OwnerEvent,
  type StoredOwnerSettings,
  type WhatsappMode,
} from "./owner-settings-rules.ts";

/**
 * The owner's settings as currently loaded, and the effective values the rest
 * of the server reads. No database import here, so pure rule modules (and
 * their tests) can use the getters; owner-settings.ts loads and saves.
 *
 * Empty until the first load, and every getter then falls back to the
 * Railway variables and old defaults: how the server behaved before.
 */
let current: StoredOwnerSettings = {};

export function setOwnerSettingsState(next: StoredOwnerSettings): void {
  current = next;
}

export function storedOwnerSettings(): StoredOwnerSettings {
  return current;
}

export const ownerAlertEmailSetting = (): string | null => resolveAlertEmail(current, process.env).value;
export const ownerWhatsappNumber = (): string => resolveOwnerWhatsapp(current, process.env).value;
/** Only a number the owner actually set (console or Railway), never the built-in default. */
export const ownerWhatsappNumberIfSet = (): string | null => {
  const r = resolveOwnerWhatsapp(current, process.env);
  return r.source === "default" ? null : r.value;
};
export const caretakerWhatsappNumber = (): string => resolveCaretakerWhatsapp(current, process.env).value;
export const caretakerName = (): string | null => resolveCaretakerName(current).value;
export const ownerSignature = (): string => resolveOwnerSignature(current).value;
export const autoreplyEnabled = (): boolean => resolveAutoreply(current, process.env).value;
export const manualUpiEnabled = (): boolean => resolveManualUpi(current).value;
export const hermesMay = (power: "hold" | "offers"): boolean => resolveHermesPower(current, power === "hold" ? "hermesHold" : "hermesOffers").value;
export const hermesAutoConvertOn = (): boolean => resolveHermesAutoConvert(current).value;
export const hermesCollabOn = (): boolean => resolveHermesCollab(current).value;
export const hermesCollabOfferOn = (): boolean => resolveHermesCollabOffer(current).value;
export const waTakeoverHoldOn = (): boolean => resolveWaTakeoverHold(current).value;
export const collabCeilings = (): CollabCeilings => resolveCollabCeilings(current).value;
export const hermesNemotronOn = (): boolean => resolveHermesNemotron(current).value;
export const instagramOn = (): boolean => resolveInstagram(current).value;
export const hermesInstagramOn = (): boolean => resolveHermesInstagram(current).value;
export const hermesInstagramClaudeFailoverOn = (): boolean => resolveHermesInstagramClaudeFailover(current).value;
export const hermesInstagramSharedOn = (): boolean => resolveHermesInstagramShared(current).value;
export const hermesCaseFileOn = (): boolean => resolveHermesCaseFile(current).value;
export const hermesGuestThreadsOn = (): boolean => resolveHermesGuestThreads(current).value;
export const hermesGeminiFirstOn = (): boolean => resolveHermesGeminiFirst(current).value;

/** shortcut: in memory, lost on restart; hermes re-reports on its next guest message, so the console shows "unknown" until then. */
let nvidiaReport: { set: boolean; at: number } | null = null;
export function recordNvidiaKeyReport(set: boolean, at: number = Date.now()): void {
  nvidiaReport = { set, at };
}
export function hermesNvidiaKey(now: number = Date.now()): NvidiaKeyStatus {
  if (!nvidiaReport) return "unknown";
  if (!nvidiaReport.set) return "missing";
  return now - nvidiaReport.at < 7 * 24 * 60 * 60_000 ? "set" : "unknown";
}
export const whatsappMode = (): WhatsappMode => resolveWhatsappMode(current, process.env).value;
export const autoSendKinds = (): readonly string[] => resolveAutoSend(current, process.env).value;
export const pushEnabledFor = (event: OwnerEvent): boolean => eventEnabled(current.pushEvents, event, "push");
export const emailEnabledFor = (event: OwnerEvent): boolean => eventEnabled(current.emailEvents, event, "email");
export const quietHoursNow = (now: Date): boolean => inQuietHours(current.quietHours, now);
