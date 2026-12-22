import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { CheckCircleIcon, SpinnerIcon } from '@/components/icons';
import { formatRupees } from '@/lib/rates';
import { CONFIG, phoneHref } from '@/lib/site';

/**
 * The ₹2,500 refundable security deposit, paid before arrival. Reached from the
 * check-in WhatsApp message's "Pay deposit" button, which builds
 * /deposit/<token>. On load the token moves out of the path into the fragment
 * (so it isn't in later Referer headers) and goes to the API in POST bodies only.
 * Not indexed (seo.ts PRIVATE_PREFIXES).
 */

type View = {
  firstName: string;
  reference: string | null;
  checkIn: string;
  checkOut: string;
  amountPaise: number;
  paid: boolean;
  online: boolean;
  upiUrl: string | null;
  qrSvg: string | null;
  payee: { upiId: string; name: string } | null;
  /** Balance mode: a Razorpay link for the same amount, when online links are on. */
  onlineUrl?: string | null;
  /** Sent only while the guest is staying (deposit paid, check-in day to the 11 am check-out). */
  stay?: {
    wifiSsid: string;
    wifiPassword: string;
    arrival: string;
    contacts: { label: string; name: string; phone: string }[];
    hostWhatsappUrl: string;
    checkIn: string;
    checkOut: string;
    mapsUrl: string;
    cafe: { name: string; hours: string; menuUrl: string; orderUrl: string };
    helplines: string;
    houseRules: { title: string; text: string; charge?: string }[];
    houseRulesUrl: string;
    notices: string[];
  } | null;
};

type RazorpaySuccess = { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string };
type RazorpayCheckout = { open: () => void; on: (event: 'payment.failed', handler: (r: { error?: { description?: string } }) => void) => void };

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => RazorpayCheckout;
  }
}

const RAZORPAY_SDK = 'https://checkout.razorpay.com/v1/checkout.js';

/** ?pay=balance: the same link shows the manual UPI QR for what is left to pay on the stay (Hermes sends it). */
function isBalance(): boolean {
  return typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('pay') === 'balance';
}

function readToken(): string {
  if (typeof window === 'undefined') return '';
  const fromPath = window.location.pathname.match(/^\/deposit\/([A-Za-z0-9_-]{24})\/?$/)?.[1];
  if (fromPath) {
    window.history.replaceState(null, '', `/deposit${isBalance() ? '?pay=balance' : ''}#${fromPath}`);
    return fromPath;
  }
  return window.location.hash.replace(/^#/, '').trim();
}

function loadRazorpay(): Promise<NonNullable<Window['Razorpay']>> {
  if (window.Razorpay) return Promise.resolve(window.Razorpay);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = RAZORPAY_SDK;
    script.async = true;
    script.onload = () => (window.Razorpay ? resolve(window.Razorpay) : reject(new Error('Checkout did not load')));
    script.onerror = () => reject(new Error('Checkout did not load'));
    document.head.appendChild(script);
  });
}

async function post<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`/api/deposit/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? 'Something went wrong. Please try again.');
  return data;
}

const pretty = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

export default function Deposit() {
  const [balanceMode] = useState(isBalance);
  const [token] = useState(readToken);
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!token) {
      setError('This deposit link is incomplete. Please open it again from your WhatsApp message.');
      return;
    }
    try {
      setView(await post<View>(balanceMode ? 'balance-view' : 'view', { token }));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [token, balanceMode]);

  useEffect(() => {
    void load();
  }, [load]);

  const pay = async () => {
    setBusy(true);
    setError(null);
    try {
      const order = await post<{ keyId: string; orderId: string; amountPaise: number; name: string }>('order', { token });
      const Razorpay = await loadRazorpay();
      const checkout = new Razorpay({
        key: order.keyId,
        order_id: order.orderId,
        amount: order.amountPaise,
        currency: 'INR',
        name: 'Raj Kuthir Homestays – Sobuj Potro',
        // UPI apps show this as the payment note; PhonePe blocked "Refundable…" as a refund-scam sign, so no refund words here.
        description: `Security deposit ${view?.reference ?? ''}`.trim(),
        theme: { color: '#2F4A3A' },
        modal: { ondismiss: () => setBusy(false) },
        handler: async (response: RazorpaySuccess) => {
          try {
            await post('verify', { token, ...response });
            await load();
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        },
      });
      checkout.on('payment.failed', (r) => {
        setError(r.error?.description ?? 'The payment did not go through. Please try again.');
        setBusy(false);
      });
      checkout.open();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  if (balanceMode) {
    return (
      <Shell>
        <div className="max-w-[560px]">
          <p className="eyebrow text-muted-foreground">Balance for your stay</p>
          {!view && !error && <p className="mt-6 flex items-center gap-2 text-sm text-muted-foreground"><SpinnerIcon /> Opening…</p>}
          {view && (
            <>
              <h1 className="mt-3 font-journal text-4xl text-primary md:text-5xl">{view.paid ? `Thank you, ${view.firstName}.` : `Hello ${view.firstName},`}</h1>
              <p className="mt-4 text-sm leading-6 text-muted-foreground">
                Your stay: {pretty(view.checkIn)} to {pretty(view.checkOut)}{view.reference ? ` · ref ${view.reference}` : ''}.
              </p>
              {view.paid ? (
                <p className="mt-8 rounded-2xl border border-olive/40 bg-olive/10 p-7 text-sm leading-6 text-primary" data-testid="text-balance-paid">
                  Nothing is left to pay on this stay in our records. If you have just paid, please send the screenshot to us on WhatsApp.
                </p>
              ) : view.upiUrl || view.onlineUrl ? (
                <div className="mt-8 space-y-5">
                  <p className="text-sm leading-6 text-primary">
                    The amount still to pay is <strong>{formatRupees(view.amountPaise)}</strong>. The refundable security deposit is separate.
                  </p>
                  {view.onlineUrl && (
                    <a
                      href={view.onlineUrl}
                      className="flex w-full items-center justify-center gap-2 rounded-full bg-primary px-5 py-4 text-sm font-semibold text-primary-foreground"
                      data-testid="button-pay-balance-online"
                    >
                      Pay {formatRupees(view.amountPaise)} online (card, UPI or net banking)
                    </a>
                  )}
                  <UpiPay view={view} />
                </div>
              ) : (
                <p className="mt-8 text-sm leading-6 text-primary">UPI payment isn't available just now. Please message us on WhatsApp.</p>
              )}
            </>
          )}
          {error && <HelpError error={error} />}
        </div>
      </Shell>
    );
  }

  return (
    <Shell>
      <div className="max-w-[560px]">
        <p className="eyebrow text-muted-foreground">Refundable security deposit</p>
        {!view && !error && (
          <p className="mt-6 flex items-center gap-2 text-sm text-muted-foreground"><SpinnerIcon /> Opening your deposit…</p>
        )}
        {view && (
          <>
            <h1 className="mt-3 font-journal text-4xl text-primary md:text-5xl">
              {view.paid ? `Thank you, ${view.firstName}.` : `Hello ${view.firstName},`}
            </h1>
            <p className="mt-4 text-sm leading-6 text-muted-foreground">
              Your stay: {pretty(view.checkIn)} to {pretty(view.checkOut)}{view.reference ? ` · ref ${view.reference}` : ''}.
            </p>
            {view.paid ? (
              <div className="mt-8 rounded-2xl border border-olive/40 bg-olive/10 p-7" data-testid="text-deposit-paid">
                <CheckCircleIcon size="md" className="text-olive-ink" />
                <h2 className="mt-4 font-journal text-3xl text-primary">Deposit received.</h2>
                <p className="mt-3 text-sm leading-6 text-muted-foreground">
                  {formatRupees(view.amountPaise)} is held safely and refunded to the same account after check-out, once the caretaker has checked the villa with you.
                </p>
                {view.stay && (
                  <div className="mt-6 space-y-6 border-t border-olive/30 pt-5 text-sm leading-6 text-primary" data-testid="text-stay-details">
                    <h3 className="font-journal text-2xl">Your stay details</h3>

                    <section className="space-y-1" data-testid="text-stay-wifi">
                      <h4 className="font-semibold">Wi-Fi</h4>
                      <p>
                        Network: <span className="font-mono">{view.stay.wifiSsid}</span>
                        {view.stay.wifiPassword ? (
                          <> · password <span className="font-mono">{view.stay.wifiPassword}</span></>
                        ) : (
                          <> · ask the caretaker for the password</>
                        )}
                      </p>
                    </section>

                    <section className="space-y-1">
                      <h4 className="font-semibold">Check-in and check-out</h4>
                      <p>Check-in {view.stay.checkIn} · Check-out {view.stay.checkOut}. Early or late timing needs the owner's approval first.</p>
                      <p>
                        <a href={view.stay.mapsUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2">Directions on Google Maps</a>
                      </p>
                      {view.stay.arrival && <p className="whitespace-pre-line">{view.stay.arrival}</p>}
                    </section>

                    <section className="space-y-1">
                      <h4 className="font-semibold">Talk to your host</h4>
                      <p>
                        <a href={view.stay.hostWhatsappUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2" data-testid="link-host-whatsapp">Chat with the host on WhatsApp</a>
                      </p>
                    </section>

                    <section className="space-y-1">
                      <h4 className="font-semibold">Important contacts</h4>
                      {view.stay.contacts.map((c) => (
                        <p key={`${c.label}-${c.phone}`}>
                          {c.label}{c.name ? ` (${c.name})` : ''}: <a href={phoneHref(c.phone)} className="underline underline-offset-2">{c.phone}</a>
                        </p>
                      ))}
                      <p>Emergency helplines: {view.stay.helplines}</p>
                    </section>

                    <section className="space-y-1">
                      <h4 className="font-semibold">{view.stay.cafe.name}</h4>
                      <p>
                        On the grounds, open {view.stay.cafe.hours}.{' '}
                        <a href={view.stay.cafe.menuUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2">Menu</a>
                        {' · '}
                        <a href={view.stay.cafe.orderUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2">Order to the villa</a>
                      </p>
                    </section>

                    <section className="space-y-2">
                      <h4 className="font-semibold">House rules</h4>
                      <ul className="space-y-2">
                        {view.stay.houseRules.map((r) => (
                          <li key={r.title}>
                            <span className="font-medium">{r.title}:</span> {r.text}
                            {r.charge && <span className="text-muted-foreground"> ({r.charge})</span>}
                          </li>
                        ))}
                      </ul>
                      {view.stay.notices.map((n) => <p key={n}>{n}</p>)}
                      <p>
                        <a href={view.stay.houseRulesUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2">House rules page</a>
                      </p>
                    </section>

                    <p className="text-xs text-muted-foreground">These details stay here until the 11 am check-out.</p>
                  </div>
                )}
              </div>
            ) : (
              <div className="mt-8 space-y-5">
                <p className="text-sm leading-6 text-primary">
                  A refundable security deposit of <strong>{formatRupees(view.amountPaise)}</strong> is paid before arrival. It is refunded to the same account after check-out, once the caretaker has checked the villa with you.
                </p>
                {view.online && (
                  <button
                    type="button"
                    onClick={() => void pay()}
                    disabled={busy}
                    className="flex w-full items-center justify-center gap-2 rounded-full bg-primary px-5 py-4 text-sm font-semibold text-primary-foreground disabled:opacity-60"
                    data-testid="button-pay-deposit"
                  >
                    {busy && <SpinnerIcon />} Pay {formatRupees(view.amountPaise)} securely
                  </button>
                )}
                {!view.online && view.upiUrl && <UpiPay view={view} />}
                <p className="text-xs leading-5 text-muted-foreground">
                  Payments are processed by Razorpay. We never see your card details or UPI PIN.
                </p>
              </div>
            )}
          </>
        )}
        {error && <HelpError error={error} />}
      </div>
    </Shell>
  );
}

/** The manual UPI option: the app button on a phone, the QR on a larger screen, and the UPI ID to pay by hand. */
function UpiPay({ view }: { view: View }) {
  if (!view.upiUrl) return null;
  return (
    <section className="space-y-4" aria-label="Pay by UPI">
      <a href={view.upiUrl} className="flex w-full items-center justify-center rounded-full bg-primary px-5 py-4 text-sm font-semibold text-primary-foreground md:hidden">
        Open my UPI app to pay {formatRupees(view.amountPaise)}
      </a>
      {view.qrSvg && (
        <div className="hidden flex-col items-center rounded-2xl border border-border bg-white p-5 md:flex">
          <div className="h-56 w-56" dangerouslySetInnerHTML={{ __html: view.qrSvg }} />
          <p className="mt-3 text-center text-xs text-pine">Scan with any UPI app. The amount fills itself.</p>
        </div>
      )}
      {view.payee && (
        <p className="text-center text-xs text-muted-foreground">
          Or pay {formatRupees(view.amountPaise)} to <span className="font-mono text-primary">{view.payee.upiId}</span> ({view.payee.name}), then send the screenshot to us on WhatsApp.
        </p>
      )}
    </section>
  );
}

function HelpError({ error }: { error: string }) {
  return (
    <p className="mt-6 rounded-xl border border-border bg-card p-4 text-sm text-primary" role="alert">
      {error} Need help? Call or WhatsApp{' '}
      <a href={phoneHref(CONFIG.hostPhone)} className="font-semibold underline underline-offset-2">{CONFIG.hostPhone}</a>.
    </p>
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
