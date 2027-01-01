/** ID photos sent together in the chat get one answer, once the chat has been quiet for a moment. */
export const ID_BATCH_QUIET_MS = 25_000;

const chains = new Map<string, Promise<unknown>>();

/** One file at a time per chat: an album read side by side let a slow check contradict a message already sent. */
export function inOrder<T>(phone: string, job: () => Promise<T>): Promise<T> {
  const next = (chains.get(phone) ?? Promise.resolve()).then(job, job);
  const tail = next.catch(() => undefined);
  chains.set(phone, tail);
  void tail.then(() => { if (chains.get(phone) === tail) chains.delete(phone); });
  return next;
}

export const filing = (phone: string): boolean => chains.has(phone);

/**
 * Every call restarts the chat's quiet timer; `reply` runs once when it expires and nothing is still being filed.
 * shortcut: kept in memory, so a restart inside the window drops that one answer (one API instance).
 */
export function batcher(reply: (phone: string, bookingId: string) => unknown, busy = filing) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const add = (phone: string, bookingId: string, quietMs = ID_BATCH_QUIET_MS): void => {
    clearTimeout(timers.get(phone));
    timers.set(phone, setTimeout(() => {
      if (busy(phone)) return add(phone, bookingId, quietMs);
      timers.delete(phone);
      void reply(phone, bookingId);
    }, quietMs));
  };
  return add;
}

/** The one reply to a batch, from what the stay holds now, whatever each file did on the way. */
export function idBatchText(input: { verified: boolean; owed: string[]; oneSide: boolean; extra: boolean }): string {
  const body = input.verified
    ? "Thank you! Every ID for your stay is accepted."
    : input.owed.length
      ? [
          `Thank you, we've checked your photos. Still needed:\n${input.owed.map((line) => `• ${line}`).join("\n")}`,
          input.oneSide ? "One photo showed only one side with no name on it. Please send it together with its front, or one photo showing both." : "",
          "Send clear photos here in this chat; one photo showing both sides is fine.",
          input.extra ? "If someone listed here isn't coming, open your upload link and press Remove." : "",
        ].filter(Boolean).join("\n\n")
      : "Thank you, we've received your photos. We're checking them and will message you if anything is needed.";
  return `${body}\n\nTeam Raj Kuthir Homestays – Sobuj Potro`;
}
