import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { AlertIcon, CheckIcon, LeafIcon, PhoneIcon, WhatsappIcon } from '@/components/icons';

import { CAFE_HOURS, CAFE_MENU } from '@/content/cafe-menu';
import { CONFIG, basePath, phoneHref } from '@/lib/site';
import { LightsSwitch } from '@/components/LightsSwitch';

/**
 * The villa QR page (/stay): the printed QR in the villa opens this.
 *
 * The guest types the mobile number they booked with; the server opens the
 * page only for whoever is staying today, and only until 11 am on check-out
 * day. Orders and requests are priced on the server from the same menu, then
 * either sent from the business WhatsApp (once the owner switches it on) or
 * handed back as a ready WhatsApp message for the guest to send.
 */

type RequestOption = { id: string; label: string; price: number; maxQty: number };

type Opened = {
  firstName: string | null;
  checkOut: string;
  wifi: { ssid: string; password: string } | null;
  cafeOpen: boolean;
  autoSend: boolean;
  requests: RequestOption[];
  spots: string[];
};

type Result = { kind: 'cafe' | 'request'; sent: boolean; whatsappUrl?: string; total: number };

const PHONE_KEY = 'villa-stay-phone';
const rupee = (n: number) => `₹${n.toLocaleString('en-IN')}`;
const keyOf = (name: string, price: number) => `${name}|${price}`;

const INPUT =
  'mt-2 w-full border-b border-border bg-transparent px-0 py-3 font-mono-ui text-lg tracking-[.06em] text-primary placeholder:text-muted-foreground/50 focus:border-primary';

function readStored(): string {
  try {
    return sessionStorage.getItem(PHONE_KEY) ?? '';
  } catch {
    return '';
  }
}

function Stepper({ qty, max, label, onChange }: { qty: number; max: number; label: string; onChange: (qty: number) => void }) {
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
        onClick={() => onChange(Math.min(max, qty + 1))}
        disabled={qty >= max}
        aria-label={`Add ${label}`}
        className="grid h-9 w-9 place-items-center rounded-full bg-primary text-lg text-primary-foreground disabled:opacity-40"
      >
        +
      </button>
    </div>
  );
}

export default function VillaStay() {
  const [phone, setPhone] = useState(readStored);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [tab, setTab] = useState<'cafe' | 'request'>('cafe');
  const [cart, setCart] = useState<Record<string, number>>({});
  const [asks, setAsks] = useState<Record<string, number>>({});
  const [spot, setSpot] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);

  useEffect(() => {
    const previous = document.title;
    document.title = 'Your stay | Raj Kuthir Homestays';
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex, nofollow';
    document.head.appendChild(meta);
    if (readStored()) void open();
    return () => {
      document.title = previous;
      meta.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const post = async (path: string, body: object) => {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(json?.error ?? 'Something went wrong. Please try again.');
    return json;
  };

  async function open(event?: FormEvent) {
    event?.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const data = (await post('/api/guest/villa/open', { phone: phone || readStored() })) as Opened;
      setOpened(data);
      setSpot(data.spots[0] ?? '');
      try {
        sessionStorage.setItem(PHONE_KEY, phone || readStored());
      } catch {
        // Storage is blocked in some in-app browsers; the guest just types the number again.
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  const cartLines = useMemo(
    () =>
      CAFE_MENU.flatMap((s) => s.groups.flatMap((g) => g.items))
        .filter((item, i, all) => all.findIndex((x) => keyOf(x.name, x.price) === keyOf(item.name, item.price)) === i)
        .filter((item) => (cart[keyOf(item.name, item.price)] ?? 0) > 0)
        .map((item) => ({ ...item, qty: cart[keyOf(item.name, item.price)]! })),
    [cart],
  );
  const askLines = (opened?.requests ?? []).filter((r) => (asks[r.id] ?? 0) > 0).map((r) => ({ ...r, qty: asks[r.id]! }));
  const lines = tab === 'cafe' ? cartLines : askLines;
  const total = lines.reduce((sum, l) => sum + l.price * l.qty, 0);

  const send = async () => {
    if (busy || lines.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const items = tab === 'cafe' ? cartLines.map(({ name, price, qty }) => ({ name, price, qty })) : askLines.map(({ id, qty }) => ({ id, qty }));
      const data = await post('/api/guest/villa/send', { phone: phone || readStored(), kind: tab, items, spot, note });
      setResult({ kind: tab, ...data });
      if (data.sent) {
        if (tab === 'cafe') setCart({});
        else setAsks({});
        setNote('');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const header = (
    <header className="border-b border-foreground/10 bg-background">
      <div className="section-shell flex h-[74px] items-center justify-between gap-6">
        <a href={`${basePath}/`} className="flex shrink-0 items-center gap-3">
          <span className="grid h-10 w-10 place-items-center rounded-full bg-primary text-primary-foreground">
            <LeafIcon size="md" />
          </span>
          <span className="leading-none">
            <span className="block font-mono-ui text-xs font-medium tracking-[.18em] text-muted-foreground">RAJ KUTHIR</span>
            <span className="font-journal text-[19px] text-primary">Homestays</span>
          </span>
        </a>
        <LightsSwitch className="ml-auto" />
      </div>
    </header>
  );

  const errorBox = error && (
    <div className="mt-6 flex items-start gap-3 rounded-[1.1rem] border border-accent/40 bg-accent/10 px-5 py-4" role="alert">
      <AlertIcon className="mt-0.5 shrink-0 text-accent" />
      <p className="text-sm leading-6 text-primary">{error}</p>
    </div>
  );

  const caretakerLink = (
    <a href={phoneHref(CONFIG.caretakerPhone)} className="flex items-center gap-2 px-2 py-3 text-[13px] font-medium text-primary">
      <PhoneIcon /> Call the caretaker
    </a>
  );

  if (!opened) {
    return (
      <div className="min-h-[100dvh] bg-background text-foreground">
        {header}
        <main className="section-shell py-16 md:py-24">
          <div className="max-w-[560px]">
            <p className="eyebrow mb-6 text-accent">Guests staying today</p>
            <h1 className="font-journal text-[clamp(2.6rem,7vw,4.4rem)] leading-[.94] tracking-[-.03em] text-primary">
              Need <em className="text-accent">anything?</em>
            </h1>
            <p className="mt-8 text-[15px] leading-7 text-muted-foreground md:text-[17px]">
              Order from Cafe Soi or ask the caretaker, right from your phone. Enter the mobile number you booked with.
            </p>
            <form onSubmit={open} className="mt-10">
              <label className="block">
                <span className="eyebrow text-muted-foreground">Mobile number</span>
                <input value={phone} onChange={(e) => setPhone(e.target.value)} type="tel" autoComplete="tel" placeholder="The number you booked with" className={INPUT} />
              </label>
              {errorBox}
              <div className="mt-8 flex flex-wrap items-center gap-4">
                <button type="submit" disabled={busy} className="rounded-full bg-primary px-6 py-4 text-sm font-semibold text-primary-foreground disabled:opacity-60">
                  {busy ? 'Checking…' : 'Continue'}
                </button>
                {caretakerLink}
              </div>
            </form>
          </div>
        </main>
      </div>
    );
  }

  const sendLabel = tab === 'cafe' ? 'Place order' : 'Send request';

  return (
    <div className="min-h-[100dvh] bg-background pb-40 text-foreground">
      {header}
      <main className="section-shell py-10 md:py-16">
        <h1 className="font-journal text-[clamp(2.2rem,6vw,3.6rem)] leading-[.95] tracking-[-.03em] text-primary">
          {opened.firstName ? <>Hello, <em className="text-accent">{opened.firstName}</em>.</> : <>Need <em className="text-accent">anything?</em></>}
        </h1>

        {opened.wifi && (
          <p className="mt-4 font-mono-ui text-sm text-muted-foreground">
            Wi-Fi: <span className="text-primary">{opened.wifi.ssid}</span> · Password: <span className="select-all text-primary">{opened.wifi.password}</span>
          </p>
        )}

        <div className="mt-8 flex gap-2" role="tablist">
          {(['cafe', 'request'] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              onClick={() => {
                setTab(t);
                setResult(null);
                setError(null);
              }}
              className={`rounded-full px-5 py-3 text-sm font-semibold ${tab === t ? 'bg-primary text-primary-foreground' : 'border border-border text-primary'}`}
            >
              {t === 'cafe' ? 'Cafe Soi' : 'Ask the caretaker'}
            </button>
          ))}
        </div>

        {result && (
          <div className="mt-6 flex items-start gap-3 rounded-[1.1rem] border border-primary/30 bg-primary/5 px-5 py-4" role="status">
            {result.sent ? <CheckIcon className="mt-0.5 shrink-0 text-primary" /> : <WhatsappIcon className="mt-0.5 shrink-0 text-primary" />}
            <div className="text-sm leading-6 text-primary">
              {result.sent ? (
                <p>{result.kind === 'cafe' ? `Sent to Cafe Soi (${rupee(result.total)}). They will bring it over shortly.` : 'Sent to the caretaker. Someone will be with you shortly.'}</p>
              ) : (
                <>
                  <p>Your message is ready. Tap below and press send in WhatsApp.</p>
                  <a href={result.whatsappUrl} target="_blank" rel="noreferrer" className="mt-3 inline-flex items-center gap-2 rounded-full bg-primary px-5 py-3 font-semibold text-primary-foreground">
                    <WhatsappIcon /> Open WhatsApp
                  </a>
                </>
              )}
            </div>
          </div>
        )}

        {tab === 'cafe' ? (
          <section className="mt-8" aria-label="Cafe Soi menu">
            <p className="text-sm text-muted-foreground">
              Open {CAFE_HOURS}. Pay Cafe Soi directly.{!opened.cafeOpen && ' The café is closed right now; you can order once it opens.'}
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
                            <Stepper qty={cart[k] ?? 0} max={20} label={item.name} onChange={(qty) => setCart((c) => ({ ...c, [k]: qty }))} />
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </details>
            ))}
          </section>
        ) : (
          <section className="mt-8" aria-label="Requests">
            <ul className="divide-y divide-border/60">
              {opened.requests.map((r) => (
                <li key={r.id} className="flex items-center justify-between gap-4 py-4">
                  <span className="text-[15px] text-primary">
                    {r.label} <span className="font-mono-ui text-sm text-muted-foreground">{r.price ? `${rupee(r.price)} each` : 'Free'}</span>
                  </span>
                  <Stepper qty={asks[r.id] ?? 0} max={r.maxQty} label={r.label} onChange={(qty) => setAsks((a) => ({ ...a, [r.id]: qty }))} />
                </li>
              ))}
            </ul>
            <p className="mt-4 text-sm text-muted-foreground">Extra bedding is paid at the villa. Every stay has a ₹2,500 refundable security deposit.</p>
          </section>
        )}

        <div className="mt-8 grid gap-6 md:grid-cols-2">
          <label className="block">
            <span className="eyebrow text-muted-foreground">Bring it to</span>
            <select value={spot} onChange={(e) => setSpot(e.target.value)} className={INPUT}>
              {opened.spots.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="eyebrow text-muted-foreground">Note (optional)</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder={tab === 'cafe' ? 'e.g. less spicy' : 'Anything else'} className={INPUT} />
          </label>
        </div>
        {errorBox}
        <div className="mt-6">{caretakerLink}</div>
      </main>

      {lines.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-40 border-t border-foreground/10 bg-background/95 backdrop-blur">
          <div className="section-shell flex items-center justify-between gap-4 py-4">
            <p className="text-sm text-primary">
              {lines.reduce((n, l) => n + l.qty, 0)} item{lines.reduce((n, l) => n + l.qty, 0) === 1 ? '' : 's'}
              {total > 0 && <> · <span className="font-semibold">{rupee(total)}</span></>}
            </p>
            <button
              type="button"
              onClick={send}
              disabled={busy || (tab === 'cafe' && !opened.cafeOpen)}
              className="rounded-full bg-primary px-6 py-4 text-sm font-semibold text-primary-foreground disabled:opacity-60"
            >
              {busy ? 'Sending…' : sendLabel}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
