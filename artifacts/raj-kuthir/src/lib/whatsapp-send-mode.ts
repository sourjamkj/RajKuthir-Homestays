/**
 * Which WhatsApp path a console button takes.
 *
 * Manual mode is the owner's own choice: messages wait in the outbox and go
 * from their personal WhatsApp, so the button opens WhatsApp for them.
 *
 * API mode is the WhatsApp Cloud API and nothing else. A send that fails must
 * be reported to the owner, never quietly replaced by the owner's personal
 * WhatsApp: that would reach the guest as a different message from a
 * different number, and the reason for the failure would be lost. So in API
 * mode the button either sends through the Cloud API or says why it cannot.
 */

/** What the owner asked for: the Business API, or their own phone. */
export type WhatsappSendPath = 'api' | 'manual';

export type WhatsappSendDecision = {
  /** The path a button takes. */
  path: WhatsappSendPath;
  /** Why the Cloud API cannot be used, in the owner's words. Null when it can. */
  blockedReason: string | null;
};

export function whatsappSendDecision(input: {
  /** The resolved WhatsApp mode from the server's settings: 'api' or 'manual'. */
  mode: string | undefined;
  /** Whether the Business API has everything it needs on Railway. */
  ready: boolean;
  /** What is missing on Railway, when something is. */
  missing?: readonly string[];
}): WhatsappSendDecision {
  if (input.mode !== 'api') return { path: 'manual', blockedReason: null };

  const missing = input.missing ?? [];
  if (missing.length) {
    return {
      path: 'api',
      blockedReason: `The WhatsApp Business API is not ready: ${missing.join('; ')}.`,
    };
  }
  if (!input.ready) {
    return { path: 'api', blockedReason: 'The WhatsApp Business API is not ready yet.' };
  }
  return { path: 'api', blockedReason: null };
}
