import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { GuestShell, Lead, MessageHost, PanelError } from '@/components/GuestShell';
import { LockIcon, MapPinIcon, SpinnerIcon } from '@/components/icons';
import { formatRupees } from '@/lib/rates';
import { CONFIG } from '@/lib/site';
import { shortDay, stayDates, todayInIndia } from '@/lib/stay-view';
import { StayApp, type Stay } from '@/components/StayApp';
import { CollabPosts, type Collab } from '@/components/CollabPosts';
import PreArrival from '@/pages/PreArrival';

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
  stay?: Stay | null;
  /** Whether every guest's ID is in: the stay page stays closed until it is. */
  ids?: 'needed' | 'checking' | 'done';
  /** Collab-code stays only: the agreed posts. */
  collab?: Collab | null;
  /** Still to pay on the stay, asked for with the deposit at check-in. */
  balancePaise?: number;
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

/** The link itself is no longer valid (404), as opposed to a page that couldn't load just now. */
class LinkClosed extends Error {}

async function post<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`/api/deposit/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new (res.status === 404 ? LinkClosed : Error)(data.error ?? 'Something went wrong. Please try again.');
  return data;
}

const message = (e: unknown) => (e instanceof TypeError ? "We couldn't reach the server. Check your connection and try again." : (e as Error).message);

export default function Deposit() {
  const [balanceMode] = useState(isBalance);
  const [token] = useState(readToken);
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [closed, setClosed] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!token) {
      setClosed(true);
      return;
    }
    try {
      setView(await post<View>(balanceMode ? 'balance-view' : 'view', { token }));
      setError(null);
    } catch (e) {
      // A stay that has ended takes its Wi-Fi and contacts with it, also on a page left open.
      if (e instanceof LinkClosed) setClosed(true);
      else setError(message(e));
    }
  }, [token, balanceMode]);

  useEffect(() => {
    void load();
  }, [load]);

  // Back on an open page (another app, a locked phone): fetch it again, so a changed Wi-Fi password or a checked ID shows at once.
  const staying = Boolean(view?.stay) || Boolean(view && view.ids !== 'done');
  useEffect(() => {
    if (!staying) return;
    const refresh = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
  }, [staying, load]);

  const pay = async () => {
    setBusy(true);
    setError(null);
    try {
      const order = await post<{ keyId: string; orderId: string; amountPaise: number; name: string; prefill?: Record<string, string> }>('order', { token });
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
        ...(order.prefill ? { prefill: order.prefill } : {}),
        modal: { ondismiss: () => setBusy(false) },
        handler: async (response: RazorpaySuccess) => {
          try {
            await post('verify', { token, ...response });
            await load();
          } catch (e) {
            setError(message(e));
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
      setError(message(e));
      setBusy(false);
    }
  };

  if (closed) {
    return (
      <GuestShell pane="closed">
        <Lead bangla big="নমস্কার" name="This link has closed" />
        <section className="gp-glass gp-panel" data-testid="text-link-closed">
          <p className="mb-4">A stay link works until check-out at 11 am. Staying with us now? Get a fresh one.</p>
          <a href="/arrive" className="gp-go">Get my link</a>
          <MessageHost />
        </section>
      </GuestShell>
    );
  }

  if (!view) {
    return (
      <GuestShell pane="opening">
        <Lead bangla big="নমস্কার" name={error ? "The page didn't open" : 'Opening your page'} />
        <section className="gp-glass gp-panel">
          {error ? (
            <>
              <PanelError>{error}</PanelError>
              <button type="button" className="gp-go" onClick={() => void load()}>Try again</button>
              <MessageHost />
            </>
          ) : (
            <p className="flex items-center gap-2" role="status"><SpinnerIcon className="animate-spin" /> One moment…</p>
          )}
        </section>
      </GuestShell>
    );
  }

  // Staying now: the deposit link becomes the guest's stay app.
  if (!balanceMode && view.paid && view.stay) return <StayApp view={{ ...view, stay: view.stay }} token={token} />;

  const who = `${view.firstName}, ${stayDates(view.checkIn, view.checkOut)}`;
  const amount = formatRupees(view.amountPaise);
  const ref = view.reference ? <p className="gp-small mt-4">Booking {view.reference}</p> : null;

  if (balanceMode) {
    return (
      <GuestShell pane="balance">
        {view.paid ? (
          <>
            <Lead bangla big="ধন্যবাদ" name="Nothing left to pay" sub={who} />
            <Panel testId="text-balance-paid">
              <p>Our records show this stay as fully paid. If you have just paid, please send us the screenshot on WhatsApp.</p>
              {ref}
              <MessageHost />
            </Panel>
          </>
        ) : (
          <>
            <Lead big={amount} name="Left to pay for your stay" sub={who} />
            <Panel>
              <p className="mb-4">The refundable security deposit is separate. <a href={`/deposit/${token}`} className="underline">Back to your deposit and stay page</a></p>
              {view.onlineUrl && <a href={view.onlineUrl} className="gp-go" data-testid="button-pay-balance-online">Pay online by card, UPI or net banking</a>}
              <UpiPay view={view} second={Boolean(view.onlineUrl)} />
              {!view.onlineUrl && !view.upiUrl && <p>Online payment isn't open just now. Message us and we'll send you a way to pay.</p>}
              {ref}
              <MessageHost />
            </Panel>
          </>
        )}
      </GuestShell>
    );
  }

  const owed = view.balancePaise ?? 0;
  // Until every ID passes, the ID step is on this page, above the deposit.
  const idsDue = view.ids !== 'done' && todayInIndia() < view.checkOut;
  const withIds = (panel: ReactNode) => idsDue
    ? <PreArrival token={token} ids={view.ids ?? 'needed'} onSaved={() => void load()}>{panel}</PreArrival>
    : null;
  const payBalance = owed > 0 ? <a href={`/deposit/${token}?pay=balance`} className="gp-go mb-2" data-testid="link-pay-balance">Pay the {formatRupees(owed)} balance</a> : null;

  if (view.paid) {
    const before = todayInIndia() < view.checkOut;
    const paidPanel = (
        <Panel testId="text-deposit-paid">
          <p className="mb-4">
            {!before
              ? `Your ${amount} goes back to the same account once the caretaker has checked the villa.`
              : view.ids === 'needed'
                ? `Your ${amount} is held safely. A photo ID is still needed: every guest's ID has to be in before the Wi-Fi, contacts and house rules open here.`
                : view.ids === 'checking'
                  ? `Your ${amount} is held safely. Your IDs are being checked. The Wi-Fi, contacts and house rules open here once they pass.`
                  : owed > 0
                    ? `Your ${amount} is held safely. A balance of ${formatRupees(owed)} is left: the Wi-Fi, contacts and house rules open here once it is received.`
                    : `Your ${amount} is held safely. On check-in day this same link opens the Wi-Fi, contacts and house rules.`}
          </p>
          {before && payBalance}
          {before && <a href={CONFIG.mapsUrl} target="_blank" rel="noreferrer" className="gp-go"><MapPinIcon size="md" /> Directions to the villa</a>}
          <CollabPosts collab={view.collab} />
          {ref}
          <MessageHost />
        </Panel>
    );
    return withIds(paidPanel) ?? (
      <GuestShell pane="paid">
        {before ? <Lead big={shortDay(view.checkIn)} name="Your deposit is in" sub={`${view.firstName}, see you from 12 noon`} /> : <Lead bangla big="ধন্যবাদ" name={`Thank you, ${view.firstName}`} sub="Your stay page closed at the 11 am check-out." />}
        {paidPanel}
      </GuestShell>
    );
  }

  const locked = view.ids !== 'done';
  const lockedWhy = view.ids === 'checking'
    ? 'Your IDs are being checked. Payment opens here once they pass.'
    : idsDue
      ? 'Payment opens once every guest’s ID above has passed.'
      : 'A guest’s photo ID is still missing, so payment is closed. Message us on WhatsApp.';

  const depositPanel = (
      <Panel>
        {idsDue && <p className="gp-strong mb-2">Step 2: {amount} refundable deposit</p>}
        {locked && <p className="gp-strong mb-4" role="status" data-testid="text-deposit-locked">{lockedWhy}</p>}
        <p className="mb-4">Pay it once{locked ? ', after the IDs' : ''}. Your stay page opens with the Wi-Fi on check-in day{owed > 0 ? ', once your balance is paid too' : ''}. The deposit comes back after check-out, once the caretaker has checked the villa with you.</p>
        {payBalance}
        {error && <PanelError>{error}</PanelError>}
        {view.online && (
          <button type="button" onClick={() => void pay()} disabled={busy || locked} className="gp-go" data-testid="button-pay-deposit">
            {locked ? <LockIcon /> : busy && <SpinnerIcon className="animate-spin" />} Pay {amount} securely
          </button>
        )}
        {!view.online && !locked && <UpiPay view={view} />}
        {!view.online && !locked && !view.upiUrl && <p>Online payment isn't open just now. Message us and we'll send you a way to pay.</p>}
        {view.online && <p className="gp-small mt-4">Razorpay takes the payment. We never see your card details or UPI PIN.</p>}
        <CollabPosts collab={view.collab} />
        {ref}
        <MessageHost />
      </Panel>
  );
  return withIds(depositPanel) ?? (
    <GuestShell pane="deposit">
      <Lead big={amount} name="Refundable deposit" sub={who} />
      {depositPanel}
    </GuestShell>
  );
}

function Panel({ children, testId }: { children: ReactNode; testId?: string }) {
  return <section className="gp-glass gp-panel" data-testid={testId}>{children}</section>;
}

/** The manual UPI option: the app button on a phone, the QR on a larger screen, and the UPI ID to pay by hand. */
function UpiPay({ view, second = false }: { view: View; second?: boolean }) {
  if (!view.upiUrl) return null;
  return (
    <section aria-label="Pay by UPI">
      <a href={view.upiUrl} className={`${second ? 'gp-or' : 'gp-go'} md:!hidden`}>Pay with my UPI app</a>
      {view.qrSvg && (
        <div className="hidden pt-4 text-center md:block">
          <div className="gp-qr gp-pay-qr" role="img" aria-label="UPI payment QR code" dangerouslySetInnerHTML={{ __html: view.qrSvg }} />
          <p className="gp-small">Scan with any UPI app. The amount fills itself.</p>
        </div>
      )}
      {view.payee && (
        <p className="gp-small mt-4">
          Or pay {formatRupees(view.amountPaise)} to <b className="gp-pass gp-strong">{view.payee.upiId}</b> ({view.payee.name}), then send us the screenshot on WhatsApp.
        </p>
      )}
    </section>
  );
}
