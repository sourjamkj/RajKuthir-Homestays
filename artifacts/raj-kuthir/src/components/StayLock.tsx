import { useState, type FormEvent } from 'react';
import { GuestShell, Lead, MessageHost, PanelError } from '@/components/GuestShell';
import { WhatsappIcon } from '@/components/icons';
import { CONFIG } from '@/lib/site';

/** The ready message, to our WhatsApp line, whose webhook answers it (api-server stay-lock.ts, isStayTap). */
const TAP = `https://wa.me/${CONFIG.bookingWhatsapp.replace(/\D/g, '')}?text=${encodeURIComponent('Open my stay page')}`;

/**
 * Shown on a phone that hasn't opened this stay yet (owner, 28 Dec 2026: "If Tap, no details needed; if forwarded,
 * enter details to login", and no codes anywhere). The tap sends us a ready message, and the reply to the booking's
 * own number has the button that opens the page. On any other phone, the booking ID and that number open it.
 */
export function StayLock({ token, firstName, reload }: { token: string; firstName: string; reload: () => Promise<void> }) {
  const [details, setDetails] = useState(false);
  const [reference, setReference] = useState('');
  const [phone, setPhone] = useState('');
  const [tapped, setTapped] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/deposit/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, reference, phone }) });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? 'Something went wrong. Please try again.');
      await reload();
    } catch (err) {
      setError(err instanceof TypeError ? "We couldn't reach the server. Check your connection and try again." : (err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const go = (to: boolean) => { setDetails(to); setError(null); };

  return (
    <GuestShell pane={details ? 'details' : 'tap'} testId="text-stay-lock">
      <Lead bangla big="স্বাগতম" name={firstName} sub={details ? 'Open it with your booking' : 'Open your stay page on this phone'} />
      <section className="gp-glass gp-panel">
        {details ? (
          <form onSubmit={(e) => void submit(e)}>
            <p>Enter the booking ID from your confirmation and the mobile number you booked with.</p>
            <div className="gp-pair gp-pair--even">
              <label>
                Booking ID
                <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="RK-20DEC-ABCDE" autoComplete="off" autoCapitalize="characters" spellCheck={false} required data-testid="input-lock-reference" />
              </label>
              <label>
                Mobile number
                <input value={phone} onChange={(e) => setPhone(e.target.value)} type="tel" inputMode="tel" autoComplete="tel" required data-testid="input-lock-phone" />
              </label>
            </div>
            {error && <PanelError>{error}</PanelError>}
            <button type="submit" disabled={busy} className="gp-go" data-testid="button-lock-details">Open my stay page</button>
            {error && <MessageHost />}
            <button type="button" className="gp-or" onClick={() => go(false)}>Back</button>
          </form>
        ) : (
          <>
            <p className="mb-4">Send us the ready message from the WhatsApp number on your booking. We reply at once with a button that opens your Wi-Fi, contacts and house rules.</p>
            <a href={TAP} target="_blank" rel="noreferrer" onClick={() => setTapped(true)} className="gp-go" data-testid="link-stay-tap"><WhatsappIcon size="md" weight="fill" /> Open with WhatsApp</a>
            {tapped && <p className="gp-strong mt-4" role="status">Sent it? Tap "Open stay page" in our reply.</p>}
            <button type="button" className="gp-or" onClick={() => go(true)} data-testid="button-use-details">Use my booking details instead</button>
          </>
        )}
        <p className="gp-small text-center">In an emergency, call <a href="tel:112" className="gp-mark">112</a>.</p>
      </section>
    </GuestShell>
  );
}
