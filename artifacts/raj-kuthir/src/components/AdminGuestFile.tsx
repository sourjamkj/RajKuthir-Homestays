import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { confirmDepositClaim, dismissDepositClaim, getNeedsYou } from '@workspace/admin-client';

import { NEEDS_YOU_KEY, refreshGuestValues } from '@/components/NeedsYou';
import { adminFetch } from '@/lib/admin-api';
import { GuestMoney } from '@/components/GuestMoney';
import {
  nextStep,
  stayChecklist,
  type CheckState,
  type GuestFileBooking,
  type GuestFileEnquiry,
  type GuestFileFailed,
  type GuestFileQuote,
  rupees,
} from '@/lib/guest-file';
import { MAX_HEADS_INPUT } from '@/lib/book-link';

export type GuestFileContext = {
  phone: string;
  contactName: string | null;
  tags: string[];
  hostNotes: string | null;
  booking: (GuestFileBooking & { id: string; guestName: string | null; pets: number | null }) | null;
  latestEnquiry:
    | (GuestFileEnquiry & {
        name: string;
        checkIn: string | null;
        checkOut: string | null;
        adults: number | null;
        children: number | null;
        pets: number | null;
      })
    | null;
  /** Every quote sent, newest first: Hermes in chat, the owner, Book & Pay holds. */
  quotes?: GuestFileQuote[];
};

const SENT_BY: Record<GuestFileQuote['sentBy'], string> = { owner: 'You', hermes: 'Hermes', website: 'Website' };
const CHANNEL: Record<GuestFileQuote['channel'], string> = { whatsapp: 'on WhatsApp', instagram: 'on Instagram', book_pay: 'Book & Pay hold' };
const sentAtLabel = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
function quoteLine(q: GuestFileQuote): string {
  const guests = q.adults + q.children;
  return [
    q.checkIn && q.checkOut ? `${shortDate(q.checkIn)} to ${shortDate(q.checkOut)}` : null,
    guests ? `${guests} guest${guests === 1 ? '' : 's'}` : null,
    q.pets ? `${q.pets} pet${q.pets === 1 ? '' : 's'}` : null,
    `${rupees(q.totalPaise)}, advance ${rupees(q.advancePaise)}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

type BookingSearchRow = { id: string; reference: string | null; guestName: string | null; checkIn: string; checkOut: string };
type CrmPatch = { contactName?: string; hostNotes?: string; tags?: string[]; assignedBookingId?: string | null };

const PRESET_TAGS = ['VIP', 'Pet guest', 'Repeat', 'Creator', 'Follow up'];
const MARK: Record<CheckState, { sign: string; tone: string; label: string }> = {
  done: { sign: '✓', tone: 'text-olive-ink', label: 'Done' },
  partial: { sign: '◐', tone: 'text-amber', label: 'Partly done' },
  todo: { sign: '○', tone: 'text-terracotta', label: 'Not done' },
  later: { sign: '○', tone: 'text-muted-foreground', label: 'Later' },
};

const indiaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
const shortDate = (iso: string) =>
  new Date(iso + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
const nights = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

function staySummary(ctx: GuestFileContext): string | null {
  const b = ctx.booking;
  const e = ctx.latestEnquiry;
  const checkIn = b?.checkIn ?? e?.checkIn;
  const checkOut = b?.checkOut ?? e?.checkOut;
  if (!checkIn || !checkOut) return null;
  const n = nights(checkIn, checkOut);
  const guests = b?.guests ?? (e ? (e.adults ?? 0) + (e.children ?? 0) : null);
  const pets = b?.pets ?? e?.pets ?? 0;
  return [
    `${shortDate(checkIn)} to ${shortDate(checkOut)}`,
    `${n} night${n === 1 ? '' : 's'}`,
    guests ? `${guests} guest${guests === 1 ? '' : 's'}` : null,
    pets ? `${pets} pet${pets === 1 ? '' : 's'}` : null,
    b ? (b.source === 'website' ? 'direct booking' : b.source) : 'enquiry',
  ]
    .filter(Boolean)
    .join(' · ');
}

const primaryBtn =
  'min-h-11 rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground transition-colors duration-300 hover:bg-primary/90 active:translate-y-px disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary';
const quietBtn =
  'min-h-11 rounded-lg border border-border px-3 py-2 text-sm font-semibold text-foreground transition-colors duration-300 hover:bg-muted active:translate-y-px disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary';
const field =
  'w-full rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/30';

/**
 * The guest's file beside their WhatsApp chat: who they are, the one next step,
 * the stay from quote to refund, the money, failed messages, and notes.
 */
export function AdminGuestFile(props: {
  phone: string;
  ctx: GuestFileContext | undefined;
  loading: boolean;
  failed: GuestFileFailed[];
  busyMessageId: string | null;
  replyWindowOpen: boolean;
  saving: boolean;
  onResend: (messageId: string) => void;
  onOpenTemplate: (kind: 'verification' | 'deposit') => void;
  onSave: (patch: CrmPatch) => Promise<unknown>;
  onInsertDraft: (text: string) => void;
  onNotice: (text: string) => void;
}) {
  const { phone, ctx, failed } = props;
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [notes, setNotes] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [newTag, setNewTag] = useState('');
  const [linking, setLinking] = useState(false);
  const [bookingQuery, setBookingQuery] = useState('');
  const [quoting, setQuoting] = useState(false);
  const [quote, setQuote] = useState({ checkIn: '', checkOut: '', adults: 2, children: 0, pets: 0 });
  const [quoteText, setQuoteText] = useState<string | null>(null);

  useEffect(() => {
    if (!ctx || ctx.phone !== phone) return;
    setName(ctx.contactName ?? ctx.booking?.guestName ?? ctx.latestEnquiry?.name ?? '');
    setNotes(ctx.hostNotes ?? '');
    setTags(ctx.tags ?? []);
    const e = ctx.latestEnquiry;
    setQuote({
      checkIn: e?.checkIn ?? '',
      checkOut: e?.checkOut ?? '',
      adults: e?.adults ?? 2,
      children: e?.children ?? 0,
      pets: e?.pets ?? 0,
    });
    // Only when a saved value itself changes: the file reloads every 30 s, and that must not wipe what is being typed.
  }, [phone, ctx?.phone, ctx?.contactName, ctx?.booking?.guestName, ctx?.hostNotes, ctx?.tags, ctx?.latestEnquiry]);

  useEffect(() => {
    setQuoteText(null);
    setLinking(false);
    setQuoting(false);
  }, [phone]);

  const bookingSearch = useQuery({
    queryKey: ['wa-crm-booking-search', bookingQuery],
    queryFn: () => adminFetch<{ bookings: BookingSearchRow[] }>('/api/admin/whatsapp/bookings/search?q=' + encodeURIComponent(bookingQuery)),
    enabled: linking,
    retry: false,
  });

  const calcQuote = useMutation({
    mutationFn: () =>
      adminFetch<{ available: boolean; reason?: string; replyText?: string }>(
        '/api/admin/whatsapp/conversations/' + encodeURIComponent(phone) + '/quote',
        { method: 'POST', body: JSON.stringify(quote) },
      ),
    onSuccess: (res) => {
      if (!res.available) {
        setQuoteText(null);
        props.onNotice(res.reason || 'Those dates are not available.');
        return;
      }
      setQuoteText(res.replyText ?? null);
    },
    onError: (error) => props.onNotice(error instanceof Error ? error.message : 'Could not work out the quote.'),
  });

  const needsYou = useQuery({ queryKey: NEEDS_YOU_KEY, queryFn: getNeedsYou, refetchInterval: 30_000, retry: false });
  const settleClaim = useMutation({
    mutationFn: (act: () => Promise<unknown>) => act(),
    onSuccess: () => refreshGuestValues(queryClient),
    onError: (error) => props.onNotice(error instanceof Error ? error.message : 'That did not go through. Try again.'),
  });

  if (props.loading && !ctx) {
    return (
      <div className="space-y-3" aria-busy="true" aria-label="Loading guest file">
        <div className="h-8 w-2/3 rounded-md bg-muted" />
        <div className="h-4 w-full rounded-md bg-muted" />
        <div className="h-24 w-full rounded-xl bg-muted" />
      </div>
    );
  }
  if (!ctx) return <p className="text-sm text-muted-foreground">Couldn't load this guest's file. Refresh to try again.</p>;

  const quotes = ctx.quotes ?? [];
  const latestQuote = quotes[0] ?? null;
  const step = nextStep({ booking: ctx.booking, enquiry: ctx.latestEnquiry, failed, today: indiaToday(), quote: latestQuote, needs: needsYou.data?.items.filter((n) => n.phone === phone) });
  const rows = stayChecklist(ctx.booking, ctx.latestEnquiry, latestQuote);
  const summary = staySummary(ctx);
  const addTag = (t: string) => {
    const tag = t.trim();
    if (tag && !tags.some((x) => x.toLowerCase() === tag.toLowerCase())) setTags((prev) => [...prev, tag]);
    setNewTag('');
  };

  return (
    <div className="space-y-6 text-sm text-foreground">
      <div>
        <h3 className="font-serif text-3xl font-semibold text-balance">{ctx.contactName || ctx.booking?.guestName || ctx.latestEnquiry?.name || '+' + phone}</h3>
        {summary && <p className="mt-1 text-muted-foreground text-pretty">{summary}</p>}
      </div>

      <div className="space-y-3 rounded-xl bg-secondary/45 p-4">
        <p className="text-pretty">
          <strong className="font-semibold">{step.text}</strong>
          {step.detail && <> {step.detail}</>}
        </p>
        {step.action && (
          <div className="flex flex-wrap gap-3">
            {step.action === 'resend' && step.messageId && (
              <button type="button" className={primaryBtn} disabled={props.busyMessageId !== null} onClick={() => props.onResend(step.messageId!)}>
                {props.busyMessageId === step.messageId ? 'Sending…' : 'Resend'}
              </button>
            )}
            {step.action === 'id_request' && (
              <button type="button" className={primaryBtn} onClick={() => props.onOpenTemplate('verification')}>
                Send ID upload link
              </button>
            )}
            {step.action === 'deposit_link' && (
              <button type="button" className={primaryBtn} onClick={() => props.onOpenTemplate('deposit')}>
                Send deposit link
              </button>
            )}
            {step.action === 'deposit_claim' && step.claimId && (
              <>
                <button type="button" className={primaryBtn} disabled={settleClaim.isPending} onClick={() => settleClaim.mutate(() => confirmDepositClaim(step.claimId!))}>
                  Confirm paid
                </button>
                <button type="button" className={quietBtn} disabled={settleClaim.isPending} onClick={() => settleClaim.mutate(() => dismissDepositClaim(step.claimId!))}>
                  Not paid
                </button>
              </>
            )}
            {step.action === 'quote' && (
              <button type="button" className={primaryBtn} onClick={() => setQuoting(true)}>
                Make a quote
              </button>
            )}
            {step.action === 'link_booking' && (
              <>
                <button type="button" className={primaryBtn} onClick={() => setLinking(true)}>
                  Link a booking
                </button>
                <button type="button" className={quietBtn} onClick={() => setQuoting(true)}>
                  Make a quote
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {rows.length > 0 && (
        <section aria-labelledby="guest-file-stay">
          <div className="mb-2 flex items-baseline justify-between gap-3">
            <h4 id="guest-file-stay" className="font-semibold">Stay</h4>
            <button type="button" className="text-xs font-semibold text-primary underline-offset-2 hover:underline" onClick={() => setLinking((v) => !v)}>
              {ctx.booking ? 'Change booking' : 'Link booking'}
            </button>
          </div>
          <ol>
            {rows.map((row) => (
              <li key={row.label} className="grid grid-cols-[1.25rem_1fr_auto] gap-2 border-t border-muted py-2">
                <span className={MARK[row.state].tone} aria-hidden="true">{MARK[row.state].sign}</span>
                <span className="sr-only">{MARK[row.state].label}:</span>
                <span className={row.state === 'later' ? 'text-muted-foreground' : ''}>{row.label}</span>
                <span className={'font-mono tabular-nums ' + (row.state === 'done' ? 'text-muted-foreground' : MARK[row.state].tone)}>{row.value}</span>
              </li>
            ))}
          </ol>
        </section>
      )}

      {linking && (
        <div className="space-y-2">
          <label className="block">
            <span className="mb-1 block font-semibold">Find the booking</span>
            <input type="search" autoFocus value={bookingQuery} onChange={(e) => setBookingQuery(e.target.value)} placeholder="Ref, guest name or phone" className={field} />
          </label>
          <ul className="max-h-48 overflow-y-auto">
            {(bookingSearch.data?.bookings ?? []).map((b) => (
              <li key={b.id} className="border-t border-muted">
                <button
                  type="button"
                  disabled={props.saving}
                  className="w-full py-2 text-left hover:text-primary focus-visible:outline-2 focus-visible:outline-primary"
                  onClick={() => void props.onSave({ assignedBookingId: b.id }).then(() => setLinking(false))}
                >
                  <span className="font-mono">{b.reference ?? 'No ref'}</span> · {b.guestName ?? 'Guest'} · {shortDate(b.checkIn)} to {shortDate(b.checkOut)}
                </button>
              </li>
            ))}
            {bookingSearch.isSuccess && !bookingSearch.data.bookings.length && <li className="py-2 text-muted-foreground">No booking matches that.</li>}
          </ul>
        </div>
      )}

      <GuestMoney
        phone={phone}
        booking={ctx.booking}
        quote={
          latestQuote
            ? { totalPaise: latestQuote.totalPaise, advancePaise: latestQuote.advancePaise }
            : ctx.latestEnquiry?.quotedTotalPaise != null
              ? { totalPaise: ctx.latestEnquiry.quotedTotalPaise, advancePaise: ctx.latestEnquiry.quotedAdvancePaise }
              : null
        }
        onChanged={() => void refreshGuestValues(queryClient)}
        onNotice={props.onNotice}
      />

      {quotes.length > 0 && (
        <section aria-labelledby="guest-file-quotes">
          <h4 id="guest-file-quotes" className="mb-2 font-semibold">Quotes sent</h4>
          <ul>
            {quotes.map((q) => (
              <li key={q.sentAt + q.totalPaise} className="border-t border-muted py-2">
                <p>{quoteLine(q)}</p>
                <p className="text-xs text-muted-foreground">
                  {sentAtLabel(q.sentAt)} · {SENT_BY[q.sentBy] ?? q.sentBy} {CHANNEL[q.channel] ?? q.channel}
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}

      {failed.length > 1 && (
        <section aria-labelledby="guest-file-failed">
          <h4 id="guest-file-failed" className="mb-2 font-semibold text-terracotta">Messages that didn't go out</h4>
          <ul>
            {failed.slice(1).map((m) => (
              <li key={m.id} className="flex items-center justify-between gap-3 border-t border-muted py-2">
                <span>{m.label}</span>
                <button type="button" className={quietBtn} disabled={props.busyMessageId !== null} onClick={() => props.onResend(m.id)}>
                  {props.busyMessageId === m.id ? 'Sending…' : 'Resend'}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <details open={quoting} onToggle={(e) => setQuoting((e.target as HTMLDetailsElement).open)}>
        <summary className="cursor-pointer font-semibold">Quote</summary>
        <div className="mt-3 space-y-3">
          <div className="grid grid-cols-2 gap-2">
            <label><span className="mb-1 block text-xs text-muted-foreground">Check-in</span>
              <input type="date" value={quote.checkIn} onChange={(e) => setQuote({ ...quote, checkIn: e.target.value })} className={field} /></label>
            <label><span className="mb-1 block text-xs text-muted-foreground">Check-out</span>
              <input type="date" value={quote.checkOut} onChange={(e) => setQuote({ ...quote, checkOut: e.target.value })} className={field} /></label>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {(['adults', 'children', 'pets'] as const).map((k) => (
              <label key={k}><span className="mb-1 block text-xs capitalize text-muted-foreground">{k}</span>
                <input type="number" min={k === 'adults' ? 1 : 0} max={k === 'pets' ? 4 : MAX_HEADS_INPUT} value={quote[k]}
                  onChange={(e) => setQuote({ ...quote, [k]: Number(e.target.value) })} className={field + ' font-mono'} /></label>
            ))}
          </div>
          <button type="button" className={quietBtn} disabled={!quote.checkIn || !quote.checkOut || calcQuote.isPending} onClick={() => calcQuote.mutate()}>
            {calcQuote.isPending ? 'Checking rates…' : 'Work out the price'}
          </button>
          {quoteText && (
            <div className="space-y-2 border-t border-muted pt-3">
              <p className="whitespace-pre-wrap text-muted-foreground">{quoteText}</p>
              {props.replyWindowOpen ? (
                <button type="button" className={primaryBtn} onClick={() => props.onInsertDraft(quoteText)}>Put quote in reply</button>
              ) : (
                <p className="text-xs text-muted-foreground">The 24-hour reply window is closed, so send it as a template from the chat.</p>
              )}
            </div>
          )}
        </div>
      </details>

      <details>
        <summary className="cursor-pointer font-semibold">Name, tags and notes</summary>
        <div className="mt-3 space-y-3">
          <label className="block"><span className="mb-1 block text-xs text-muted-foreground">Name</span>
            <input type="text" value={name} onChange={(e) => setName(e.target.value)} className={field} /></label>
          <div>
            <span className="mb-1 block text-xs text-muted-foreground">Tags</span>
            <div className="flex flex-wrap gap-2">
              {tags.map((t) => (
                <button key={t} type="button" onClick={() => setTags((prev) => prev.filter((x) => x !== t))}
                  className="rounded-md bg-muted px-2 py-1 text-xs font-semibold hover:bg-secondary" aria-label={`Remove tag ${t}`}>
                  {t} ×
                </button>
              ))}
              {PRESET_TAGS.filter((t) => !tags.includes(t)).map((t) => (
                <button key={t} type="button" onClick={() => addTag(t)} className="rounded-md border border-dashed border-border px-2 py-1 text-xs text-muted-foreground hover:text-foreground">
                  + {t}
                </button>
              ))}
            </div>
            <input type="text" value={newTag} onChange={(e) => setNewTag(e.target.value)} placeholder="New tag, then Enter"
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addTag(newTag); } }} className={field + ' mt-2'} />
          </div>
          <label className="block"><span className="mb-1 block text-xs text-muted-foreground">Private notes</span>
            <textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Preferences, requests, pet details" className={field + ' resize-y'} /></label>
          <button type="button" className={primaryBtn} disabled={props.saving} onClick={() => void props.onSave({ contactName: name, tags, hostNotes: notes })}>
            {props.saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </details>
    </div>
  );
}
