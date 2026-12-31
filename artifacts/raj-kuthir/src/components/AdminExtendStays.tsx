import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarPlus, Check, Loader2 } from 'lucide-react';

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConfirmBox } from '@/components/ConfirmBox';
import { adminFetch } from '@/lib/admin-api';
import { formatRupees } from '@/lib/ledger-api';
import { MAX_HEADS_INPUT } from '@/lib/book-link';

/**
 * Current and upcoming stays. "Change" opens a window to add nights (where
 * the nights next to the stay are free), guests or pets, or an extra charge
 * alone. It suggests a price by your rule: added nights at the stay's own
 * price per night (never below the rate card), added guests by the site's rule
 * (editable), pets by the pet charge; you can change the amount. On confirm
 * the booking changes (the guest's reminders follow) and the confirmation
 * shows what is left to pay with a fresh QR, channel bookings included.
 * Nothing is sent to the guest.
 */

export const EXTENSIONS_KEY = ['/api/admin/extensions'];

type Source = 'manual' | 'direct' | 'bookingCom' | 'airbnb' | 'makeMyTrip';

type Stay = {
  id: string;
  reference: string | null;
  source: Source;
  guestName: string | null;
  checkIn: string;
  checkOut: string;
  guests: number | null;
  pets: number | null;
  grossPaise: number | null;
  receivedPaise: number | null;
  freeBefore: number;
  freeAfter: number;
  /** The latest Change a stay on this booking, which Undo takes back. */
  lastChange: { amountPaise: number; at: string; note: string | null } | null;
};

type Quote = {
  ok: true;
  addedNights: number;
  perNight: Array<{ date: string; paise: number }>;
  roomPaise: number;
  ownNightPaise: number;
  addedGuests: number;
  extraGuestNightPaise: number | null;
  extraGuestPaise: number;
  petPaise: number;
  totalPaise: number;
};

const SOURCE: Record<Source, string> = {
  manual: 'Manual',
  direct: 'Website',
  bookingCom: 'Booking.com',
  airbnb: 'Airbnb',
  makeMyTrip: 'MakeMyTrip',
};

const day = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(y!, m! - 1, d!)));
};

const addDays = (iso: string, days: number) => {
  const at = new Date(`${iso}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
};

const nightsWord = (n: number) => `${n} night${n === 1 ? '' : 's'}`;

/** "Change a stay": every stay, or with `bookingId` that one stay only (the Front desk's record). */
export function AdminExtendStays({ bookingId }: { bookingId?: string } = {}) {
  const query = useQuery({
    queryKey: EXTENSIONS_KEY,
    queryFn: () => adminFetch<{ stays: Stay[] }>('/api/admin/extensions'),
    refetchInterval: 5 * 60_000,
  });
  const [open, setOpen] = useState<Stay | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const stays = (query.data?.stays ?? []).filter((s) => !bookingId || s.id === bookingId);
  if (query.isLoading || (stays.length === 0 && !done)) return null;

  return (
    <section id="extend" className="mb-8 scroll-mt-6 rounded-2xl border border-border bg-card p-5" aria-label="Change a stay" data-testid="section-extend">
      <div className="flex items-center gap-2">
        <CalendarPlus size={16} className="text-primary" />
        <h2 className="font-journal text-2xl text-primary">Change a stay · {stays.length}</h2>
      </div>
      <p className="mt-1 text-[12px] text-muted-foreground">Add nights, guests or pets. The price is suggested; you can change it. For a named charge, use Add charge under Money. Nothing is sent to the guest.</p>
      {done && (
        <p className="mt-3 flex items-center gap-1 text-[12px] text-primary" data-testid="text-extend-done">
          <Check size={13} /> {done}
        </p>
      )}
      <ul className="mt-4 space-y-3">
        {stays.map((stay) => (
          <li key={stay.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-background p-3" data-testid={`row-extend-${stay.id}`}>
            <div className="text-sm text-primary">
              <p>
                <span className="mr-2 rounded-full bg-secondary px-2 py-0.5 text-[10px] font-bold uppercase tracking-[.08em] text-primary">{SOURCE[stay.source]}</span>
                {stay.guestName ?? 'Guest'} · {day(stay.checkIn)} → {day(stay.checkOut)}
                {stay.reference && <span className="ml-2 text-[11px] text-muted-foreground">{stay.reference}</span>}
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {[
                  stay.freeAfter > 0 && `${stay.freeAfter >= 14 ? '14+' : stay.freeAfter} free after`,
                  stay.freeBefore > 0 && `${stay.freeBefore} free before`,
                ]
                  .filter(Boolean)
                  .join(' · ') || 'No free nights next to it'}
              </p>
              {stay.lastChange && (
                <p className="mt-1 text-[11px] text-muted-foreground" data-testid={`text-extend-last-${stay.id}`}>
                  Last change: {formatRupees(stay.lastChange.amountPaise)} on {new Date(stay.lastChange.at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}
                </p>
              )}
            </div>
            <div className="flex items-center gap-2">
            {stay.lastChange && <UndoButton stay={stay} onDone={(text) => setDone(text)} />}
            <button
              type="button"
              onClick={async () => {
                setDone(null);
                // Open on the booking as it is now, not as this list last saw it.
                const fresh = await query.refetch();
                setOpen(fresh.data?.stays.find((s) => s.id === stay.id) ?? stay);
              }}
              className="flex items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-[11px] font-bold uppercase tracking-[.08em] text-primary-foreground"
              data-testid="button-extend-open"
            >
              <CalendarPlus size={13} /> Change
            </button>
            </div>
          </li>
        ))}
      </ul>
      {open && <ExtendDialog stay={open} onClose={() => setOpen(null)} onDone={(text) => { setOpen(null); setDone(text); }} />}
    </section>
  );
}

function ExtendDialog({ stay, onClose, onDone }: { stay: Stay; onClose: () => void; onDone: (text: string) => void }) {
  const queryClient = useQueryClient();
  const [before, setBefore] = useState(0);
  const [after, setAfter] = useState(0);
  const [guests, setGuests] = useState(stay.guests ?? 1);
  const [pets, setPets] = useState(stay.pets ?? 0);
  const [guestRate, setGuestRate] = useState('');
  const [what, setWhat] = useState('');
  const [amount, setAmount] = useState('');
  const checkIn = addDays(stay.checkIn, -before);
  const checkOut = addDays(stay.checkOut, after);
  const guestRateValid = /^\d*$/.test(guestRate);
  const adding = before + after > 0 || guests !== (stay.guests ?? 1) || pets !== (stay.pets ?? 0);

  const quote = useQuery({
    queryKey: ['extension-quote', stay.id, checkIn, checkOut, guests, pets, guestRate],
    queryFn: () =>
      adminFetch<{ quote: Quote }>(`/api/admin/bookings/${stay.id}/extension/quote`, {
        method: 'POST',
        body: JSON.stringify({ checkIn, checkOut, guests, pets, extraGuestNightRupees: guestRate === '' ? undefined : Number(guestRate) }),
      }),
    enabled: guestRateValid,
    retry: false,
  });
  const priced = quote.data?.quote;

  // The amount follows the rate card until the owner types their own.
  const [edited, setEdited] = useState(false);
  useEffect(() => {
    if (priced && !edited) setAmount(String(priced.totalPaise / 100));
  }, [priced, edited]);

  const confirm = useMutation({
    mutationFn: () =>
      adminFetch<{ amountPaise: number }>(`/api/admin/bookings/${stay.id}/extension`, {
        method: 'POST',
        body: JSON.stringify({
          checkIn,
          checkOut,
          guests,
          pets,
          extraGuestNightRupees: guestRate === '' ? undefined : Number(guestRate),
          what: what.trim() || undefined,
          expectedCheckIn: stay.checkIn,
          expectedCheckOut: stay.checkOut,
          amountRupees: Number(amount),
        }),
      }),
    onSuccess: (result) => {
      // Every view of this booking (the Front desk's Stays tab, the Guests page, the calendar) reads it again.
      void queryClient.invalidateQueries();
      onDone(`${stay.guestName ?? 'Guest'}: ${day(checkIn)} → ${day(checkOut)}, ${guests} guest${guests === 1 ? '' : 's'}, ${formatRupees(result.amountPaise)} added to collect. The confirmation now shows it with a QR.`);
    },
  });

  const amountValid = /^\d+$/.test(amount);
  const amountPaise = amountValid ? Number(amount) * 100 : 0;
  const newGross = stay.grossPaise === null ? null : stay.grossPaise + amountPaise;
  const isOta = stay.source !== 'manual' && stay.source !== 'direct';

  return (
    <Dialog open onOpenChange={(value) => !value && onClose()}>
      <DialogContent className="max-w-md" data-testid="dialog-extend">
        <DialogHeader>
          <DialogTitle>Change {stay.guestName ?? 'this stay'}</DialogTitle>
          <DialogDescription>
            Now {day(stay.checkIn)} → {day(stay.checkOut)}, {stay.guests ?? '?'} guest{stay.guests === 1 ? '' : 's'}
            {stay.pets ? ` and ${stay.pets} pet${stay.pets === 1 ? '' : 's'}` : ''}. Added nights cost the stay's own price per night, never less than the rate card.
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-3 text-sm">
          {stay.freeBefore > 0 && (
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-bold uppercase tracking-[.08em] text-muted-foreground">Arrive earlier</span>
              <select value={before} onChange={(e) => { setBefore(Number(e.target.value)); setEdited(false); }} className="rounded-lg border border-border bg-background px-2 py-2" data-testid="select-extend-before">
                {Array.from({ length: stay.freeBefore + 1 }, (_, n) => (
                  <option key={n} value={n}>{n === 0 ? 'No' : `+${nightsWord(n)}`}</option>
                ))}
              </select>
            </label>
          )}
          {stay.freeAfter > 0 && (
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-bold uppercase tracking-[.08em] text-muted-foreground">Stay longer</span>
              <select value={after} onChange={(e) => { setAfter(Number(e.target.value)); setEdited(false); }} className="rounded-lg border border-border bg-background px-2 py-2" data-testid="select-extend-after">
                {Array.from({ length: stay.freeAfter + 1 }, (_, n) => (
                  <option key={n} value={n}>{n === 0 ? 'No' : `+${nightsWord(n)}`}</option>
                ))}
              </select>
            </label>
          )}
        </div>

        <div className="grid grid-cols-3 gap-3 text-sm">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-bold uppercase tracking-[.08em] text-muted-foreground">Guests</span>
            <input type="number" min={stay.guests ?? 1} max={MAX_HEADS_INPUT} value={guests} onChange={(e) => { setGuests(Number(e.target.value)); setEdited(false); }} className="rounded-lg border border-border bg-background px-2 py-2" data-testid="select-change-guests" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-bold uppercase tracking-[.08em] text-muted-foreground">Pets</span>
            <select value={pets} onChange={(e) => { setPets(Number(e.target.value)); setEdited(false); }} className="rounded-lg border border-border bg-background px-2 py-2" data-testid="select-change-pets">
              {Array.from({ length: 6 - (stay.pets ?? 0) + 1 }, (_, n) => (stay.pets ?? 0) + n).map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-bold uppercase tracking-[.08em] text-muted-foreground">₹ per added guest a night</span>
            <input inputMode="numeric" placeholder="Usual rate" value={guestRate} onChange={(e) => { setGuestRate(e.target.value.trim()); setEdited(false); }} className="rounded-lg border border-border bg-background px-2 py-2" data-testid="input-change-guest-rate" />
          </label>
        </div>

        <label className="flex flex-col gap-1 text-sm">
          <span className="text-[11px] font-bold uppercase tracking-[.08em] text-muted-foreground">What it is for (optional)</span>
          <input value={what} maxLength={80} onChange={(e) => setWhat(e.target.value)} placeholder="e.g. 4th guest, late checkout" className="rounded-lg border border-border bg-background px-2 py-2" data-testid="input-change-what" />
        </label>

        <p className="text-sm text-primary">New stay: {day(checkIn)} → {day(checkOut)}, {guests} guest{guests === 1 ? '' : 's'}{pets ? `, ${pets} pet${pets === 1 ? '' : 's'}` : ''}</p>

        {quote.isLoading && <Loader2 className="h-4 w-4 animate-spin text-primary" />}
        {quote.error && <p className="text-[12px] text-[#A65E45]">{(quote.error as Error).message}</p>}
        {priced && (
          <div className="space-y-2 rounded-xl border border-border bg-background p-3 text-[13px]">
            <ul className="space-y-0.5">
              {priced.perNight.map((n) => (
                <li key={n.date} className="flex justify-between"><span>{day(n.date)}</span><span>{formatRupees(n.paise)}</span></li>
              ))}
              {priced.extraGuestPaise > 0 && (
                <li className="flex justify-between"><span>{priced.addedGuests} added guest{priced.addedGuests === 1 ? '' : 's'}{priced.extraGuestNightPaise === null ? '' : ` × ${formatRupees(priced.extraGuestNightPaise)}`} a night</span><span>{formatRupees(priced.extraGuestPaise)}</span></li>
              )}
              {priced.petPaise > 0 && <li className="flex justify-between"><span>Pets</span><span>{formatRupees(priced.petPaise)}</span></li>}
            </ul>
            <p className="flex justify-between border-t border-border pt-2 font-bold text-primary">
              <span>Suggested{priced.addedNights ? `, ${nightsWord(priced.addedNights)}` : ''}</span><span>{formatRupees(priced.totalPaise)}</span>
            </p>
            <label className="flex items-center justify-between gap-2">
              <span>Amount to add (₹)</span>
              <input
                inputMode="numeric"
                value={amount}
                onChange={(e) => {
                  setEdited(true);
                  setAmount(e.target.value.trim());
                }}
                className="w-28 rounded-lg border border-border bg-card px-2 py-1 text-right"
                data-testid="input-extend-amount"
              />
            </label>
            <p className="text-[11px] text-muted-foreground">
              {newGross === null
                ? 'The booking amount is not filled in yet, so the added amount goes in the booking note.'
                : isOta
                  ? `${formatRupees(amountPaise)} is owed to you directly, on top of what ${SOURCE[stay.source]} collected; the confirmation shows it with a QR.`
                  : `Booking total ${formatRupees(stay.grossPaise)} → ${formatRupees(newGross)}; balance to collect ${formatRupees(newGross - (stay.receivedPaise ?? 0))}.`}
              {isOta && before + after > 0 && ` Extra nights are a direct sale: they block every channel's calendar, ${SOURCE[stay.source]} included.`}
            </p>
          </div>
        )}

        {confirm.error && <p className="text-[12px] text-[#A65E45]">{(confirm.error as Error).message}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-full border border-border px-4 py-2 text-[11px] font-bold uppercase tracking-[.08em] text-muted-foreground">
            Cancel
          </button>
          <button
            type="button"
            disabled={!priced || !amountValid || (!adding && amountPaise <= 0) || confirm.isPending}
            onClick={() => confirm.mutate()}
            className="flex items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-[11px] font-bold uppercase tracking-[.08em] text-primary-foreground disabled:opacity-50"
            data-testid="button-extend-confirm"
          >
            {confirm.isPending && <Loader2 size={13} className="animate-spin" />} Save change
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Takes back the latest change on a stay, from a box that says what will happen. */
function UndoButton({ stay, onDone }: { stay: Stay; onDone: (text: string) => void }) {
  const queryClient = useQueryClient();
  const [sure, setSure] = useState(false);
  const change = stay.lastChange;
  const undo = useMutation({
    mutationFn: () =>
      adminFetch<{ restored: boolean; amountPaise: number }>(`/api/admin/bookings/${stay.id}/extension/undo`, { method: 'POST', body: '{}' }),
    onSuccess: (result) => {
      setSure(false);
      void queryClient.invalidateQueries();
      onDone(
        result.restored
          ? `${stay.guestName ?? 'Guest'}: the last change is undone, and the booking is back as it was before it. ${formatRupees(result.amountPaise)} is no longer due.`
          : `${stay.guestName ?? 'Guest'}: the booking was already put back, so only the ${formatRupees(result.amountPaise)} extra was removed. It is no longer due.`,
      );
    },
  });
  return (
    <>
      <button
        type="button"
        onClick={() => {
          undo.reset();
          setSure(true);
        }}
        disabled={undo.isPending}
        className="flex items-center gap-1.5 rounded-full border border-border px-4 py-2 text-[11px] font-bold uppercase tracking-[.08em] text-primary"
        data-testid="button-extend-undo"
      >
        Undo last change
      </button>
      <ConfirmBox
        open={sure}
        title={`Undo ${stay.guestName ?? 'this guest'}'s last change?`}
        description="Nothing is sent to the guest."
        confirmLabel="Undo change"
        onConfirm={() => undo.mutate()}
        onCancel={() => setSure(false)}
        pending={undo.isPending}
        error={undo.error instanceof Error ? undo.error.message : null}
        testId="confirm-extend-undo"
      >
        {change && (
          <>
            <p>
              <span className="font-bold">Removes:</span> {formatRupees(change.amountPaise)} recorded on{' '}
              {new Date(change.at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}, so it is no longer due.
            </p>
            {change.note && <p className="text-[12px] text-muted-foreground">{change.note}</p>}
            <p className="text-[12px] text-muted-foreground">
              If the booking still shows this change, its dates, guests and total go back to before it. If it was already put back by hand, only the {formatRupees(change.amountPaise)} is removed.
            </p>
          </>
        )}
      </ConfirmBox>
    </>
  );
}
