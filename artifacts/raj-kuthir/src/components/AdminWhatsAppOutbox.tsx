import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Ban, CheckCheck, Clock3, Hourglass, PenLine } from 'lucide-react';

import { adminFetch } from '@/lib/admin-api';
import { manualWhatsappLink, type OutboxMessage, type WhatsappMode } from '@workspace/admin-client';

/**
 * The outbox as chats: one thread per guest number, each message the site
 * sends (sent, scheduled, waiting for you, failed) laid out like a WhatsApp
 * conversation, with Approve / Retry / Cancel / Resend on the bubble itself.
 */

type Outbox = { configured: boolean; enabled: boolean; mode: WhatsappMode; messages: OutboxMessage[]; pausedBookingIds?: string[] };
export const OUTBOX_KEY = ['/api/notifications'];

export const OUTBOX_KIND_LABEL: Record<OutboxMessage['kind'], string> = {
  booking_confirmed: 'Confirmation PDF',
  checkin_reminder: 'Arrival reminder',
  checkin_welcome: 'Check-in welcome',
  checkout_today: 'Checkout reminder',
  review_request: 'Review request',
  verification_reminder: 'ID verification reminder',
  booking_received: 'Booking received (deposit notice)',
  checkin_deposit: 'Check-in day: pay deposit',
  balance_due: 'Balance reminder',
  deposit_refunded: 'Deposit refunded',
  owner_new_booking: 'New booking alert (to you)',
  enquiry_quote: 'Enquiry quote',
};

type Filter = 'all' | 'waiting' | 'scheduled' | 'sent' | 'cancelled';
const FILTERS: { key: Filter; label: string; match: (m: OutboxMessage) => boolean }[] = [
  { key: 'all', label: 'All', match: (m) => m.status !== 'cancelled' && m.status !== 'sent' },
  { key: 'waiting', label: 'Needs you', match: (m) => m.status === 'draft' || m.status === 'failed' },
  { key: 'scheduled', label: 'Scheduled', match: (m) => m.status === 'pending' },
  { key: 'sent', label: 'Sent', match: (m) => m.status === 'sent' },
  { key: 'cancelled', label: 'Cancelled', match: (m) => m.status === 'cancelled' },
];

const IST = 'Asia/Kolkata';
const dayKey = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: IST }).format(new Date(iso));
const clock = (iso: string) => new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: IST }).format(new Date(iso));
function dayLabel(key: string): string {
  const today = dayKey(new Date().toISOString());
  const tomorrow = dayKey(new Date(Date.now() + 86_400_000).toISOString());
  if (key === today) return 'Today';
  if (key === tomorrow) return 'Tomorrow';
  return new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: IST }).format(new Date(`${key}T12:00:00+05:30`));
}

const at = (m: OutboxMessage) => m.sentAt ?? m.sendAfter;
// Only arrival/confirmation messages wait on ID verification (and deposit) in claimDueMessages.
const ID_HELD_KINDS = new Set<OutboxMessage['kind']>(['booking_confirmed', 'checkin_reminder', 'checkin_welcome', 'checkin_deposit', 'balance_due']);
export const pastDue = (m: OutboxMessage) => m.status === 'pending' && new Date(m.sendAfter).getTime() < Date.now();
export const idHeld = (m: OutboxMessage) => pastDue(m) && ID_HELD_KINDS.has(m.kind);
export const dueSoon = (m: OutboxMessage) => pastDue(m) && !ID_HELD_KINDS.has(m.kind);
// shortcut: the guest's first name comes from the greeting or template preview; add guestName to /api/notifications if previews change.
const nameOf = (ms: OutboxMessage[]) =>
  ms.map((m) => /^(?:Hello|Hi|Good morning)\s+([^,.!\s]+)/.exec(m.preview)?.[1] ?? /\bfor\s+([A-Z][A-Za-z]+)/.exec(m.preview)?.[1]).find(Boolean) ?? null;

type Thread = { phone: string; name: string | null; messages: OutboxMessage[]; waiting: number; next: OutboxMessage | null };

function threadsOf(all: OutboxMessage[], match: (m: OutboxMessage) => boolean): Thread[] {
  const byPhone = new Map<string, OutboxMessage[]>();
  for (const m of all) byPhone.set(m.toPhone, [...(byPhone.get(m.toPhone) ?? []), m]);
  return [...byPhone]
    .filter(([, ms]) => ms.some(match))
    .map(([phone, ms]) => {
      const sorted = [...ms].sort((a, b) => at(a).localeCompare(at(b)));
      return {
        phone,
        name: nameOf(sorted),
        messages: sorted,
        waiting: ms.filter(FILTERS[1]!.match).length,
        next: sorted.find((m) => m.status === 'pending') ?? null,
      };
    })
    // Needs-you first, then whoever has the soonest message going out.
    .sort((a, b) => b.waiting - a.waiting || (a.next ? at(a.next) : '9').localeCompare(b.next ? at(b.next) : '9'));
}

const PILL = 'inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] font-bold';

export function AdminWhatsAppOutbox({ enabled }: { enabled: boolean }) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<Filter>('all');
  const [phone, setPhone] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const outbox = useQuery({ queryKey: OUTBOX_KEY, queryFn: () => adminFetch<Outbox>('/api/notifications'), enabled, refetchInterval: 60_000 });
  const all = outbox.data?.messages ?? [];
  const manual = outbox.data?.mode === 'manual';
  const match = FILTERS.find((f) => f.key === filter)!.match;
  const threads = threadsOf(all, match);
  const thread = threads.find((t) => t.phone === phone) ?? null;

  useEffect(() => {
    if (threads.length && !threads.some((t) => t.phone === phone)) setPhone(threads[0]!.phone);
  }, [threads, phone]);

  const act = useMutation({
    mutationFn: async (input: { path: string; done: string; body?: object }) => {
      await adminFetch(input.path, { method: 'POST', body: JSON.stringify(input.body ?? {}) });
      return input.done;
    },
    onSuccess: (done) => {
      setNotice(done);
      void queryClient.invalidateQueries({ queryKey: OUTBOX_KEY });
    },
    onError: (error) => setNotice(error instanceof Error ? error.message : 'Something went wrong.'),
  });
  const approve = (m: OutboxMessage, done: string) => act.mutate({ path: `/api/notifications/${m.id}/approve`, done });
  const pausedBookings = new Set(outbox.data?.pausedBookingIds ?? []);
  const bookingId = thread?.messages.find((m) => m.bookingId)?.bookingId ?? null;
  const bookingPaused = bookingId ? pausedBookings.has(bookingId) : false;

  const shown = (thread?.messages ?? []).filter((m) => filter === 'all' || match(m));
  let lastDay = '';

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex flex-wrap gap-2" role="tablist" aria-label="Outbox filter">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              role="tab"
              aria-selected={filter === f.key}
              onClick={() => setFilter(f.key)}
              className={`${PILL} transition-colors ${filter === f.key ? 'bg-primary text-primary-foreground' : 'border border-border text-primary hover:border-primary'}`}
            >
              {f.label} · {all.filter(f.match).length}
            </button>
          ))}
        </div>
        {!manual && all.some(dueSoon) && (
          <button
            type="button"
            disabled={act.isPending}
            onClick={() => act.mutate({ path: '/api/notifications/drain', done: 'Sent due queued messages.' })}
            className={`${BTN} bg-primary text-primary-foreground`}
          >
            Send due now ({all.filter(dueSoon).length})
          </button>
        )}
      </div>

      {notice && (
        <p role="status" className="flex items-start justify-between gap-3 border-b border-border bg-secondary px-4 py-2 text-[13px] text-primary">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss">✕</button>
        </p>
      )}

      <div className="grid min-h-[520px] md:grid-cols-[minmax(230px,0.8fr)_minmax(0,1.7fr)]">
        <aside className="border-b border-border md:border-b-0 md:border-r" aria-label="Guests">
          {outbox.isLoading && <p className="p-4 text-sm text-muted-foreground">Loading the outbox…</p>}
          {outbox.isError && <p className="p-4 text-sm text-destructive">Could not load the outbox.</p>}
          {outbox.data && !threads.length && <p className="p-4 text-sm text-muted-foreground">Nothing here.</p>}
          <ul className="max-h-[560px] divide-y divide-border overflow-y-auto">
            {threads.map((t) => (
              <li key={t.phone}>
                <button
                  type="button"
                  onClick={() => { setPhone(t.phone); setNotice(null); }}
                  aria-current={t.phone === phone ? 'true' : undefined}
                  className={`w-full px-4 py-3 text-left transition-colors hover:bg-secondary/70 ${t.phone === phone ? 'bg-secondary' : ''}`}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-semibold text-primary">{t.name ?? t.phone}</span>
                    {t.waiting > 0 && <span className="rounded-full bg-terracotta px-2 py-0.5 text-[10px] font-bold text-white">{t.waiting}</span>}
                  </span>
                  <span className="mt-0.5 block text-[11px] text-muted-foreground">{t.name ? t.phone : ' '}</span>
                  <span className="mt-1 flex items-center gap-1 truncate text-xs text-muted-foreground">
                    {t.next ? (
                      <>
                        <Clock3 size={12} aria-hidden />{' '}
                        {OUTBOX_KIND_LABEL[t.next.kind]} · {idHeld(t.next) ? 'Held for ID check' : dueSoon(t.next) ? 'Due now' : `${dayLabel(dayKey(t.next.sendAfter))} ${clock(t.next.sendAfter)}`}
                      </>
                    ) : (
                      'Nothing scheduled'
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </aside>

        <div className="flex min-w-0 flex-col">
          {!thread && <div className="grid flex-1 place-items-center p-8 text-center text-sm text-muted-foreground">Choose a guest to see their messages.</div>}
          {thread && (
            <>
              <div className="border-b border-border px-4 py-3">
                <p className="font-semibold text-primary">{thread.name ?? thread.phone}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {thread.name ? `${thread.phone} · ` : ''}
                  {thread.messages.filter((m) => m.status === 'sent').length} sent · {thread.messages.filter((m) => m.status === 'pending').length} scheduled
                </p>
                {bookingId && (
                  <p className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                    {bookingPaused && <span className="font-semibold text-terracotta">All messages for this stay are paused.</span>}
                    <button
                      type="button"
                      disabled={act.isPending}
                      className={`${BTN} border border-border text-primary`}
                      onClick={() => act.mutate({
                        path: `/api/notifications/bookings/${bookingId}/${bookingPaused ? 'resume' : 'pause'}`,
                        done: bookingPaused ? 'Resumed: this stay\'s messages go out again.' : 'Paused: nothing more is sent for this stay until you resume.',
                      })}
                    >
                      {bookingPaused ? 'Resume this stay' : 'Pause this stay'}
                    </button>
                  </p>
                )}
              </div>
              <ol className="flex-1 space-y-3 overflow-y-auto bg-background/60 p-4" aria-label={`Messages to ${thread.name ?? thread.phone}`}>
                {shown.map((m) => {
                  const day = pastDue(m) ? 'held' : dayKey(at(m));
                  const separator = day !== lastDay;
                  lastDay = day;
                  return (
                    <li key={m.id}>
                      {separator && (
                        <p className="my-3 text-center">
                          <span className="rounded-full bg-card px-3 py-1 text-[10px] font-bold uppercase tracking-[.08em] text-muted-foreground shadow-xs">
                            {day === 'held' ? 'Waiting to go' : dayLabel(day)}
                          </span>
                        </p>
                      )}
                      <Bubble
                        m={m}
                        manual={manual}
                        busy={act.isPending}
                        onApprove={approve}
                        onCancel={(x) => {
                          if (window.confirm(`Cancel "${OUTBOX_KIND_LABEL[x.kind]}"? It will not be sent. You can restore it from the Cancelled tab.`)) act.mutate({ path: `/api/notifications/${x.id}/cancel`, done: 'Cancelled.' });
                        }}
                        onRestore={(x) => {
                          if (window.confirm(`Restore "${OUTBOX_KIND_LABEL[x.kind]}"? It goes at its time, or now if that has passed. ID and deposit checks still apply.`)) act.mutate({ path: `/api/notifications/${x.id}/restore`, done: 'Restored.' });
                        }}
                        onPause={(x, paused) => act.mutate({ path: `/api/notifications/${x.id}/${paused ? 'pause' : 'resume'}`, done: paused ? 'Paused: it will not go out until you resume it.' : 'Resumed.' })}
                        onReschedule={(x, iso) => act.mutate({ path: `/api/notifications/${x.id}/reschedule`, body: { sendAfter: iso }, done: 'Rescheduled.' })}
                      />
                    </li>
                  );
                })}
              </ol>
            </>
          )}
        </div>
      </div>
    </>
  );
}

const BTN = 'cursor-pointer rounded-full px-3 py-1.5 text-[10px] font-bold uppercase tracking-[.08em] disabled:cursor-not-allowed disabled:opacity-40';

function Bubble({ m, manual, busy, onApprove, onCancel, onRestore, onPause, onReschedule }: {
  m: OutboxMessage;
  manual: boolean;
  busy: boolean;
  onApprove: (m: OutboxMessage, done: string) => void;
  onCancel: (m: OutboxMessage) => void;
  onRestore: (m: OutboxMessage) => void;
  onPause: (m: OutboxMessage, paused: boolean) => void;
  onReschedule: (m: OutboxMessage, iso: string) => void;
}) {
  const [moving, setMoving] = useState(false);
  const [when, setWhen] = useState('');
  // Failed, or accepted but not delivered: red, so it never reads like a sent one (Sourja, 21 Dec 2026).
  const failed = m.status === 'failed' || (m.status === 'sent' && m.deliveryStatus === 'failed');
  const tone = failed ? 'border-2 border-destructive bg-destructive/10 text-foreground' : {
    sent: 'bg-primary text-primary-foreground',
    pending: 'border border-dashed border-primary/40 bg-card text-foreground',
    draft: 'border border-amber/50 bg-amber/5 text-foreground',
    failed: 'border border-terracotta/50 bg-terracotta/5 text-foreground',
    cancelled: 'border border-border bg-card/60 text-muted-foreground',
  }[m.status];
  const meta = failed ? 'text-destructive font-semibold' : m.status === 'sent' ? 'text-primary-foreground/70' : 'text-muted-foreground';
  const status = {
    sent: <><CheckCheck size={13} aria-hidden /> {m.deliveryStatus === 'read' ? 'Read' : m.deliveryStatus === 'delivered' ? 'Delivered' : m.deliveryStatus === 'failed' ? 'Delivery failed' : 'Accepted by WhatsApp'} {clock(m.sentAt ?? m.sendAfter)}</>,
    pending: m.pausedAt
      ? <><Hourglass size={12} aria-hidden /> Paused by you</>
      : idHeld(m)
      ? <><Hourglass size={12} aria-hidden /> {m.kind === 'booking_confirmed' ? 'Goes out once the ID is verified' : 'Held: waiting for the ID check'}</>
      : dueSoon(m)
        ? <><Clock3 size={12} aria-hidden /> Queued — sending shortly</>
        : <><Clock3 size={12} aria-hidden /> Scheduled {clock(m.sendAfter)}</>,
    draft: <><PenLine size={12} aria-hidden /> Waiting for you</>,
    failed: <><AlertTriangle size={12} aria-hidden /> Not sent</>,
    cancelled: <><Ban size={12} aria-hidden /> Cancelled</>,
  }[m.status];

  return (
    <div className="flex justify-end">
      <div className={`max-w-[88%] rounded-2xl rounded-br-md px-3.5 py-2.5 ${tone}`}>
        <p className={`text-[10px] font-bold uppercase tracking-[.08em] ${meta}`}>{OUTBOX_KIND_LABEL[m.kind]}</p>
        <p className={`mt-1 whitespace-pre-wrap break-words text-sm ${m.status === 'cancelled' ? 'line-through' : ''}`}>{m.preview}</p>
        {m.error && (m.status !== 'sent' || failed) && <p className="mt-1 text-[12px] font-medium text-destructive">{m.error}</p>}
        <p className={`mt-1.5 flex items-center justify-end gap-1 text-[10px] ${meta}`}>{status}</p>
        {(m.status === 'draft' || m.status === 'failed') && (
          <div className="mt-2 flex flex-wrap justify-end gap-2">
            {manual ? (
              <a className={`${BTN} bg-primary text-primary-foreground`} href={manualWhatsappLink(m.toPhone, m.preview)} target="_blank" rel="noreferrer">Open in WhatsApp</a>
            ) : (
              <button type="button" disabled={busy} className={`${BTN} bg-primary text-primary-foreground`} onClick={() => onApprove(m, 'Sending now (guest messages wait until 8 am during 11 pm–8 am).')}>
                {m.status === 'failed' ? 'Retry' : 'Approve and send'}
              </button>
            )}
            <button type="button" disabled={busy} className={`${BTN} border border-border text-primary`} onClick={() => onCancel(m)}>Cancel</button>
          </div>
        )}
        {m.status === 'cancelled' && (
          <div className="mt-2 flex justify-end">
            <button type="button" disabled={busy} className={`${BTN} border border-border text-primary`} onClick={() => onRestore(m)}>Restore</button>
          </div>
        )}
        {m.status === 'pending' && (
          <div className="mt-2 flex flex-wrap justify-end gap-2">
            {!manual && dueSoon(m) && (
              <button type="button" disabled={busy} className={`${BTN} bg-primary text-primary-foreground`} onClick={() => onApprove(m, 'Sending due message now.')}>
                Send now
              </button>
            )}
            <button type="button" disabled={busy} className={`${BTN} border border-border text-primary`} onClick={() => onPause(m, !m.pausedAt)}>{m.pausedAt ? 'Resume' : 'Pause'}</button>
            <button type="button" disabled={busy} className={`${BTN} border border-border text-primary`} onClick={() => setMoving((v) => !v)}>Reschedule</button>
            <button type="button" disabled={busy} className={`${BTN} border border-border text-primary`} onClick={() => onCancel(m)}>Cancel</button>
          </div>
        )}
        {moving && (m.status === 'pending' || m.status === 'draft') && (
          <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
            <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} aria-label="New send time" className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground" />
            <button type="button" disabled={busy || !when} className={`${BTN} bg-primary text-primary-foreground`} onClick={() => { onReschedule(m, new Date(when).toISOString()); setMoving(false); }}>Save time</button>
          </div>
        )}
        {m.status === 'sent' && !manual && (
          <div className="mt-2 flex justify-end">
            <button type="button" disabled={busy} className={`${BTN} border border-primary-foreground/30 text-primary-foreground`} onClick={() => onApprove(m, 'Sending it again now.')}>Resend</button>
          </div>
        )}
      </div>
    </div>
  );
}
