import { useEffect, useState } from 'react';
import { AlertIcon, LeafIcon, WhatsappIcon } from '@/components/icons';

import { CAFE_HOURS, CAFE_MENU, CAFE_PHONE } from '@/content/cafe-menu';
import { basePath } from '@/lib/site';
import { cafeOpenAt, orderLink, orderTotal, type OrderLine } from '@/lib/cafe-order';
import { LightsSwitch } from '@/components/LightsSwitch';

/**
 * The page behind the printed Cafe Soi QR (/order).
 *
 * Open to anyone who scans: pick dishes, add a name and bungalow number, tap
 * Place order, and the guest's own WhatsApp opens with the order addressed to
 * the café manager. Nothing goes through our server or the business number.
 */

const DETAILS_KEY = 'cafe-order-details';
const rupee = (n: number) => `₹${n.toLocaleString('en-IN')}`;
const keyOf = (name: string, price: number) => `${name}|${price}`;
const INPUT =
  'mt-2 w-full border-b border-border bg-transparent px-0 py-3 text-lg text-primary placeholder:text-muted-foreground/50 focus:border-primary';

// The café lists a few dishes twice at two prices, so an item is its name AND price.
const ITEMS = CAFE_MENU.flatMap((s) => s.groups.flatMap((g) => g.items)).filter(
  (item, i, all) => all.findIndex((x) => keyOf(x.name, x.price) === keyOf(item.name, item.price)) === i,
);

function readDetails(): { name: string; bungalow: string } {
  try {
    const saved = JSON.parse(localStorage.getItem(DETAILS_KEY) ?? '{}');
    return { name: String(saved.name ?? ''), bungalow: String(saved.bungalow ?? '') };
  } catch {
    return { name: '', bungalow: '' };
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
  const [details, setDetails] = useState(readDetails);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const previous = document.title;
    document.title = 'Order from Cafe Soi | Raj Kuthir Homestays';
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex, nofollow';
    document.head.appendChild(meta);
    return () => {
      document.title = previous;
      meta.remove();
    };
  }, []);

  const lines: OrderLine[] = ITEMS.filter((i) => (cart[keyOf(i.name, i.price)] ?? 0) > 0).map((i) => ({
    ...i,
    qty: cart[keyOf(i.name, i.price)]!,
  }));
  const count = lines.reduce((n, l) => n + l.qty, 0);
  const open = cafeOpenAt(new Date());

  const placeOrder = () => {
    if (!details.name.trim() || !details.bungalow.trim()) {
      setError('Please add your name and bungalow number so the café knows where to bring it.');
      document.getElementById('order-details')?.scrollIntoView({ behavior: 'smooth' });
      return;
    }
    if (!open) {
      setError(`Cafe Soi takes orders ${CAFE_HOURS}. Please order again when it opens.`);
      return;
    }
    setError(null);
    try {
      localStorage.setItem(DETAILS_KEY, JSON.stringify(details));
    } catch {
      // Storage is blocked in some in-app browsers; they just type it again next time.
    }
    window.location.href = orderLink(CAFE_PHONE, lines, { ...details, note });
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
          Hungry? <em className="text-accent">Order here.</em>
        </h1>
        <p className="mt-5 text-[15px] leading-7 text-muted-foreground">
          Pick your dishes, add your bungalow number and tap Place order. Your WhatsApp opens with the order ready to send to the
          café. Open {CAFE_HOURS}; pay Cafe Soi directly.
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

        <div id="order-details" className="mt-10 grid gap-6 md:grid-cols-3">
          <label className="block">
            <span className="eyebrow text-muted-foreground">Your name</span>
            <input value={details.name} onChange={(e) => setDetails((d) => ({ ...d, name: e.target.value }))} autoComplete="name" maxLength={60} className={INPUT} />
          </label>
          <label className="block">
            <span className="eyebrow text-muted-foreground">Bungalow number</span>
            <input value={details.bungalow} onChange={(e) => setDetails((d) => ({ ...d, bungalow: e.target.value }))} maxLength={30} className={INPUT} />
          </label>
          <label className="block">
            <span className="eyebrow text-muted-foreground">Note (optional)</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="e.g. less spicy" className={INPUT} />
          </label>
        </div>

        {error && (
          <div className="mt-6 flex items-start gap-3 rounded-[1.1rem] border border-accent/40 bg-accent/10 px-5 py-4" role="alert">
            <AlertIcon className="mt-0.5 shrink-0 text-accent" />
            <p className="text-sm leading-6 text-primary">{error}</p>
          </div>
        )}
      </main>

      {count > 0 && (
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
