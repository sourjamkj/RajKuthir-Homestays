import { useState, type FormEvent } from 'react';
import { GuestShell, Lead, MessageHost, PanelError } from '@/components/GuestShell';
import { SunsetLine } from '@/components/HeroLights';
import { SpinnerIcon, WhatsappIcon } from '@/components/icons';

/**
 * The arrival QR at the villa opens this page (owner's flow, step 6). The guest types their
 * booking reference and the last four digits of their mobile; the deposit link then goes to
 * the WhatsApp number already on the booking. The answer is the same whether or not the
 * details matched, so the page tells a stranger nothing. Not indexed (seo.ts PRIVATE_PREFIXES).
 */
export default function Arrive() {
  const [reference, setReference] = useState('');
  const [phoneLast4, setPhoneLast4] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/arrive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference, phoneLast4 }),
      });
      const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
      if (!res.ok) throw new Error(data.error ?? 'Something went wrong. Please try again.');
      setDone(data.message ?? 'Thank you.');
    } catch (e) {
      // fetch itself fails with a TypeError when the phone is offline.
      setError(e instanceof TypeError ? "We couldn't reach the server. Check your connection and try again." : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <GuestShell pane="done">
        <Lead bangla big="স্বাগতম" name="Check your WhatsApp." />
        <section className="gp-glass gp-panel" data-testid="text-arrive-done">
          <p role="status">{done}</p>
          <p className="gp-small my-4">Nothing after a minute? Check the reference in your confirmation and try again.</p>
          <button type="button" className="gp-go" onClick={() => setDone(null)}>Try again</button>
          <MessageHost />
        </section>
      </GuestShell>
    );
  }

  return (
    <GuestShell pane="form">
      <Lead bangla big="স্বাগতম" name="You've arrived." sub={<SunsetLine />} />
      <form onSubmit={(e) => void submit(e)} className="gp-glass gp-panel">
        <p className="gp-strong">Get the Wi-Fi and your stay page</p>
        <div className="gp-pair">
          <label>
            Booking reference
            <input
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder="RK-20DEC-ABCDE"
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              required
              data-testid="input-arrive-reference"
            />
          </label>
          <label>
            Mobile, last 4
            <input
              value={phoneLast4}
              onChange={(e) => setPhoneLast4(e.target.value.replace(/\D/g, '').slice(0, 4))}
              inputMode="numeric"
              pattern="\d{4}"
              title="The last four digits of your mobile number"
              autoComplete="off"
              required
              className="gp-last4"
              data-testid="input-arrive-phone"
            />
          </label>
        </div>
        {error && <PanelError>{error}</PanelError>}
        <button type="submit" disabled={busy} className="gp-go" data-testid="button-arrive">
          {busy ? <SpinnerIcon className="animate-spin" /> : <WhatsappIcon size="md" weight="fill" />} Send my link
        </button>
        <p className="gp-small mt-4">We'll WhatsApp it to the number on your booking. Your refundable deposit comes first, then the Wi-Fi opens.</p>
        {error && <MessageHost />}
      </form>
    </GuestShell>
  );
}
