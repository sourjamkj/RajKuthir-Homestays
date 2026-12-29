import { useEffect, useState, type FormEvent } from 'react';
import { AlertIcon, BackIcon, LeafIcon, WhatsappIcon } from '@/components/icons';

import { CONFIG, basePath } from '@/lib/site';
import { LightsSwitch } from '@/components/LightsSwitch';

/**
 * For a guest without their link: the booking reference and mobile lead to their stay page (Deposit.tsx),
 * which holds the Wi-Fi and contacts and asks for the WhatsApp tap. Nothing private is shown here.
 */

const whatsappUrl = `https://wa.me/${CONFIG.hostPhone.replace(/\D/g, '')}`;

export default function Welcome() {
  const [reference, setReference] = useState('');
  const [phone, setPhone] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const previous = document.title;
    document.title = 'Your stay | Raj Kuthir Homestays';

    // Keep the unlock page out of search results. It is not a secret — the
    // gate is the reference — but there is no reason to index it.
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex, nofollow';
    document.head.appendChild(meta);

    return () => {
      document.title = previous;
      meta.remove();
    };
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (loading) return;

    setLoading(true);
    setError(null);

    try {
      const response = await fetch('/api/guest/lookup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference, phone }),
      });

      const body = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(body?.error ?? 'Something went wrong. Please try again.');
      } else {
        window.location.assign(`${basePath}${(body as { stayPath: string }).stayPath}`);
      }
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-[100dvh] bg-background text-foreground">
      <header className="border-b border-foreground/10 bg-background">
        <div className="section-shell flex h-[74px] items-center justify-between gap-6">
          <a href={`${basePath}/`} className="flex shrink-0 items-center gap-3" data-testid="link-welcome-brand">
            <span className="grid h-10 w-10 place-items-center rounded-full bg-primary text-primary-foreground">
              <LeafIcon size="md" />
            </span>
            <span className="leading-none">
              <span className="block font-mono-ui text-xs font-medium tracking-[.18em] text-muted-foreground">RAJ KUTHIR</span>
              <span className="font-journal text-[19px] text-primary">Homestays</span>
            </span>
          </a>
          <LightsSwitch className="ml-auto" />
          <a
            href={`${basePath}/`}
            className="flex items-center gap-2 text-[13px] font-medium text-muted-foreground transition-colors hover:text-primary"
            data-testid="link-welcome-back"
          >
            <BackIcon /> Back to the stay
          </a>
        </div>
      </header>

      <main className="section-shell py-16 md:py-24">
        <div className="max-w-[560px]">
          <p className="eyebrow mb-6 text-accent">Guests only</p>
          <h1 className="font-journal text-[clamp(2.8rem,7vw,4.8rem)] leading-[.94] tracking-[-.03em] text-primary">
            Everything you<br /><em className="text-accent">need on arrival.</em>
          </h1>
          <p className="mt-8 text-[15px] leading-7 text-muted-foreground md:text-[17px]">
            Enter the booking reference from your confirmation to open your stay page, with the Wi-Fi and
            who to call for what. It opens on check-in day once the deposit is paid.
          </p>

          <form onSubmit={submit} className="mt-10" data-testid="form-guest-lookup">
            <label className="block">
              <span className="eyebrow text-muted-foreground">Booking reference</span>
              <input
                value={reference}
                onChange={(event) => setReference(event.target.value)}
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                placeholder="e.g. 1234567890 or HMABC1234"
                className="mt-2 w-full border-b border-border bg-transparent px-0 py-3 font-mono-ui text-lg tracking-[.06em] text-primary placeholder:text-muted-foreground/50 focus:border-primary"
                data-testid="input-booking-reference"
              />
            </label>

            <p className="mt-3 text-xs leading-5 text-muted-foreground">
              We sent this to you on WhatsApp when your stay was confirmed. It looks like
              RK-17SEP-7K4MQ. Spaces, dashes and capitals do not matter.
            </p>

            <label className="mt-7 block">
              <span className="eyebrow text-muted-foreground">Mobile number</span>
              <input
                value={phone}
                onChange={(event) => setPhone(event.target.value)}
                type="tel"
                autoComplete="tel"
                placeholder="The number you booked with"
                className="mt-2 w-full border-b border-border bg-transparent px-0 py-3 font-mono-ui text-lg tracking-[.06em] text-primary placeholder:text-muted-foreground/50 focus:border-primary"
                data-testid="input-guest-phone"
              />
            </label>

            {error && (
              <div className="mt-6 flex items-start gap-3 rounded-[1.1rem] border border-accent/40 bg-accent/10 px-5 py-4" role="alert" data-testid="status-lookup-error">
                <AlertIcon className="mt-0.5 shrink-0 text-accent" />
                <p className="text-sm leading-6 text-primary">{error}</p>
              </div>
            )}

            <div className="mt-8 flex flex-wrap items-center gap-4">
              <button
                type="submit"
                disabled={loading}
                className="flex items-center gap-3 rounded-full bg-primary px-6 py-4 text-sm font-semibold text-primary-foreground transition-transform hover:-translate-y-0.5 active:scale-95 disabled:opacity-60"
                data-testid="button-guest-lookup"
              >
                {loading ? 'Checking…' : 'Open my stay page'}                </button>
              <a
                href={whatsappUrl}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-2 px-2 py-3 text-[13px] font-medium text-primary"
                data-testid="link-welcome-whatsapp"
              >
                <WhatsappIcon /> Ask the host
              </a>
            </div>
          </form>
        </div>

      </main>
    </div>
  );
}
