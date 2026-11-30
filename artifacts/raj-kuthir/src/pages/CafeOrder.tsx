import { useEffect, useState, type FormEvent } from 'react';
import { AlertIcon, LeafIcon, WhatsappIcon } from '@/components/icons';

import { CAFE_HOURS, CAFE_MENU, CAFE_PHONE } from '@/content/cafe-menu';
import { basePath } from '@/lib/site';
import { BUNGALOW, cafeOpenAt, orderLink, orderTotal, type OrderLine } from '@/lib/cafe-order';
import { LightsSwitch } from '@/components/LightsSwitch';

/**
 * The page behind the printed Cafe Soi QR (/order).
 *
 * The guest enters their booking ID first; the server fills in their name
 * while they are staying. Then they pick dishes, tap Place order, and their
 * own WhatsApp opens with the order addressed to the café manager. The order
 * itself never goes through our server or the business number.
 */

const REFERENCE_KEY = 'cafe-order-booking-id';

type Guest = { guestName: string | null; reference: string; checkOut: string; guests: number | null };
const rupee = (n: number) => `₹${n.toLocaleString('en-IN')}`;
const keyOf = (name: string, price: number) => `${name}|${price}`;
const INPUT =
  'mt-2 w-full border-b border-border bg-transparent px-0 py-3 text-lg text-primary placeholder:text-muted-foreground/50 focus:border-primary';

// The café lists a few dishes twice at two prices, so an item is its name AND price.
const ITEMS = CAFE_MENU.flatMap((s) => s.groups.flatMap((g) => g.items)).filter(
  (item, i, all) => all.findIndex((x) => keyOf(x.name, x.price) === keyOf(item.name, item.price)) === i,
);

function readReference(): string {
  try {
    return localStorage.getItem(REFERENCE_KEY) ?? '';
  } catch {
    return '';
  }
}

function Stepper({ qty, label, onChange }: { qty: number; label: string; onChange: (qty: number) => void }) {
  return (
    <div className="flex shrink-0 items-center gap-2">
      {qty > 0 && (
        <>
          <button type="button" onClick={() => onChange(qty - 1)} aria-label={`One less ${label}`} className="grid h-9 w-9 place-items-center rounded-full border border-border text-lg text-primary">
            −
          </button>
          <span className="w-5 text-center font-mono-ui text-sm text-primary" aria-live="polite">{qty}</span>
        </>
      )}
      <button
        type="button"
        onClick={() => onChange(Math.min(20, qty + 1))}
        disabled={qty >= 20}
        aria-label={`Add ${label}`}
        className="grid h-9 w-9 place-items-center rounded-full bg-primary text-lg text-primary-foreground disabled:opacity-40"
      >
        +
      </button>
    </div>
  );
}

export default function CafeOrder() {
  const [cart, setCart] = useState<Record<string, number>>({});
  const [reference, setReference] = useState(readReference);
  const [guest, setGuest] = useState<Guest | null>(null);
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const previous = document.title;
    document.title = 'Order from Cafe Soi | Raj Kuthir Homestays';
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex, nofollow';
    document.head.appendChild(meta);
    if (readReference()) void findBooking();
    return () => {
      document.title = previous;
      meta.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function findBooking(event?: FormEvent) {
    event?.preventDefault();
    const wanted = (reference || readReference()).trim();
    if (checking || !wanted) return;
    setChecking(true);
    setError(null);
    try {
      const response = await fetch('/api/guest/order-lookup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: wanted }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(body?.error ?? 'Something went wrong. Please try again.');
        return;
      }
      setGuest(body as Guest);
      try {
        localStorage.setItem(REFERENCE_KEY, wanted);
      } catch {
        // Storage is blocked in some in-app browsers; they just type it again next time.
      }
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setChecking(false);
    }
  }

  const lines: OrderLine[] = ITEMS.filter((i) => (cart[keyOf(i.name, i.price)] ?? 0) > 0).map((i) => ({
    ...i,
    qty: cart[keyOf(i.name, i.price)]!,
  }));
  const count = lines.reduce((n, l) => n + l.qty, 0);
  const open = cafeOpenAt(new Date());

  const placeOrder = () => {
    if (!guest) return;
    if (!open) {
      setError(`Cafe Soi takes orders ${CAFE_HOURS}. Please order again when it opens.`);
      return;
    }
    setError(null);
    const name = guest.guestName?.trim() || 'Guest';
    window.location.href = orderLink(CAFE_PHONE, lines, { name, reference: guest.reference, bungalow: BUNGALOW, note });
  };

  return (
    <div className="min-h-[100dvh] bg-background pb-36 text-foreground">
      <header className="border-b border-foreground/10 bg-background">
        <div className="section-shell flex h-[74px] items-center justify-between gap-6">
          <a href={`${basePath}/`} className="flex shrink-0 items-center gap-3">
            <span className="grid h-10 w-10 place-items-center rounded-full bg-primary text-primary-foreground">
              <LeafIcon size="md" />
            </span>
            <span className="leading-none">
              <span className="block font-mono-ui text-xs font-medium tracking-[.18em] text-muted-foreground">CAFE SOI</span>
              <span className="font-journal text-[19px] text-primary">Order on WhatsApp</span>
            </span>
          </a>
          <LightsSwitch className="ml-auto" />
        </div>
      </header>

      <main className="section-shell py-10 md:py-16">
        <h1 className="font-journal text-[clamp(2.4rem,7vw,4rem)] leading-[.94] tracking-[-.03em] text-primary">
          {guest ? <>Hello, <em className="text-accent">{guest.guestName?.trim().split(/\s+/)[0] || 'there'}</em>.</> : <>Hungry? <em className="text-accent">Order here.</em></>}
        </h1>

        {!guest ? (
          <form onSubmit={findBooking} className="mt-8 max-w-[560px]">
            <p className="text-[15px] leading-7 text-muted-foreground">
              Enter your booking ID and we will fill in your details. It is on your booking confirmation: our RK- reference, or the
              booking number from Booking.com, Airbnb or MakeMyTrip.
            </p>
            <label className="mt-8 block">
              <span className="eyebrow text-muted-foreground">Booking ID</span>
              <input
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                placeholder="e.g. RK-17SEP-7K4MQ"
                className={`${INPUT} font-mono-ui tracking-[.06em]`}
              />
            </label>
            {error && (
              <div className="mt-6 flex items-start gap-3 rounded-[1.1rem] border border-accent/40 bg-accent/10 px-5 py-4" role="alert">
                <AlertIcon className="mt-0.5 shrink-0 text-accent" />
                <p className="text-sm leading-6 text-primary">{error}</p>
              </div>
            )}
            <button type="submit" disabled={checking} className="mt-8 rounded-full bg-primary px-6 py-4 text-sm font-semibold text-primary-foreground disabled:opacity-60">
              {checking ? 'Checking…' : 'Continue'}
            </button>
          </form>
        ) : (
          <>
        <p className="mt-5 text-[15px] leading-7 text-muted-foreground">
          Booking {guest.reference} · {BUNGALOW}. Pick your dishes and tap Place order: your WhatsApp opens with the order ready to
          send to the café. Open {CAFE_HOURS}; pay Cafe Soi directly.
          {!open && <strong className="block text-accent">The café is closed right now.</strong>}
        </p>

        {CAFE_MENU.map((section) => (
          <details key={section.id} className="mt-6 border-b border-border pb-4" open={section.id === CAFE_MENU[0]?.id}>
            <summary className="cursor-pointer font-journal text-2xl text-primary">{section.title}</summary>
            {section.groups.map((group) => (
              <div key={group.title} className="mt-4">
                <p className="eyebrow text-muted-foreground">{group.title}</p>
                <ul className="mt-2 divide-y divide-border/60">
                  {group.items.map((item) => {
                    const k = keyOf(item.name, item.price);
                    return (
                      <li key={k} className="flex items-center justify-between gap-4 py-3">
                        <span className="text-[15px] text-primary">
                          {item.name} <span className="font-mono-ui text-sm text-muted-foreground">{rupee(item.price)}</span>
                        </span>
                        <Stepper qty={cart[k] ?? 0} label={item.name} onChange={(qty) => setCart((c) => ({ ...c, [k]: qty }))} />
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </details>
        ))}

        <label className="mt-10 block max-w-[560px]">
          <span className="eyebrow text-muted-foreground">Note for the café (optional)</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="e.g. less spicy" className={INPUT} />
        </label>

        {error && (
          <div className="mt-6 flex items-start gap-3 rounded-[1.1rem] border border-accent/40 bg-accent/10 px-5 py-4" role="alert">
            <AlertIcon className="mt-0.5 shrink-0 text-accent" />
            <p className="text-sm leading-6 text-primary">{error}</p>
          </div>
        )}
          </>
        )}
      </main>

      {guest && count > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-40 border-t border-foreground/10 bg-background/95 backdrop-blur">
          <div className="section-shell flex items-center justify-between gap-4 py-4">
            <p className="text-sm text-primary">
              {count} item{count === 1 ? '' : 's'} · <span className="font-semibold">{rupee(orderTotal(lines))}</span>
            </p>
            <button type="button" onClick={placeOrder} className="flex items-center gap-2 rounded-full bg-primary px-6 py-4 text-sm font-semibold text-primary-foreground">
              <WhatsappIcon /> Place order
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
