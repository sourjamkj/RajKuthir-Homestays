import { useState, type FormEvent, type ReactNode } from 'react';
import { CheckCircleIcon, SpinnerIcon } from '@/components/icons';
import { CONFIG, phoneHref } from '@/lib/site';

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
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell>
      <div className="max-w-[520px]">
        <p className="eyebrow text-muted-foreground">Welcome to Sobuj Potro</p>
        <h1 className="mt-3 font-journal text-4xl text-primary md:text-5xl">You've arrived.</h1>
        {done ? (
          <div className="mt-8 rounded-2xl border border-olive/40 bg-olive/10 p-7" data-testid="text-arrive-done">
            <CheckCircleIcon size="md" className="text-olive-ink" />
            <p className="mt-4 text-sm leading-6 text-primary">{done}</p>
            <p className="mt-3 text-sm leading-6 text-muted-foreground">
              Your stay page has the deposit payment first; once it is paid, the same page shows the Wi-Fi, contacts and house rules until check-out. Scan this QR again any time to get the link.
            </p>
          </div>
        ) : (
          <form onSubmit={(e) => void submit(e)} className="mt-8 space-y-5">
            <p className="text-sm leading-6 text-muted-foreground">
              Enter your booking reference and the last four digits of the mobile number on your booking. We'll send your link to that WhatsApp number: the security deposit first, then your stay page with the Wi-Fi, contacts and house rules once it is paid.
            </p>
            <label className="block text-sm text-primary">
              Booking reference
              <input
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="RK-20DEC-ABCDE"
                autoCapitalize="characters"
                required
                className="mt-2 w-full rounded-xl border border-border bg-card px-4 py-3 font-mono text-sm"
                data-testid="input-arrive-reference"
              />
            </label>
            <label className="block text-sm text-primary">
              Last four digits of your mobile
              <input
                value={phoneLast4}
                onChange={(e) => setPhoneLast4(e.target.value.replace(/\D/g, '').slice(0, 4))}
                inputMode="numeric"
                pattern="\d{4}"
                required
                className="mt-2 w-full rounded-xl border border-border bg-card px-4 py-3 font-mono text-sm"
                data-testid="input-arrive-phone"
              />
            </label>
            <button
              type="submit"
              disabled={busy}
              className="flex w-full items-center justify-center gap-2 rounded-full bg-primary px-5 py-4 text-sm font-semibold text-primary-foreground disabled:opacity-60"
              data-testid="button-arrive"
            >
              {busy && <SpinnerIcon />} Send my link
            </button>
          </form>
        )}
        {error && (
          <p className="mt-6 rounded-xl border border-border bg-card p-4 text-sm text-primary" role="alert">
            {error} Need help? Call or WhatsApp{' '}
            <a href={phoneHref(CONFIG.hostPhone)} className="font-semibold underline underline-offset-2">{CONFIG.hostPhone}</a>.
          </p>
        )}
      </div>
    </Shell>
  );
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-[100dvh] bg-background text-foreground">
      <header className="border-b border-foreground/10">
        <div className="mx-auto max-w-[1180px] px-5 py-5">
          <a href="/" className="font-mono-ui text-xs tracking-[.18em] text-muted-foreground">RAJ KUTHIR HOMESTAYS</a>
          <span className="ml-2 font-journal text-xl text-primary">Sobuj Potro</span>
        </div>
      </header>
      <main className="mx-auto max-w-[1180px] px-5 py-12 md:py-20">{children}</main>
    </div>
  );
}
