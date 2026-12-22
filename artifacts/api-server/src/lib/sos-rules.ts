/**
 * The owner's alert when a staying guest presses SOS on the stay page (owner, 22 Dec 2026:
 * "SOS on clicking will alert me always"). Pure: the route sends it with notifyOwner.
 * Repeat presses within the same two minutes share one alert, so a worried guest tapping
 * again doesn't bury the first one; a press after that alerts again.
 */
export function sosAlert(
  stay: { bookingId: string; guestName: string | null; guestPhone?: string | null; reference: string | null },
  now: Date,
): { title: string; body: string; dedupeKey: string } {
  const who = (stay.guestName ?? "").trim() || "A staying guest";
  const ref = stay.reference ? ` (${stay.reference})` : "";
  const call = stay.guestPhone ? ` Call them now: ${stay.guestPhone}.` : " Call them now.";
  return {
    title: "🚨 SOS from your guest",
    body: `${who}${ref} pressed SOS on the stay page at Sobuj Potro.${call}`,
    dedupeKey: `sos:${stay.bookingId}:${Math.floor(now.getTime() / 120_000)}`,
  };
}
