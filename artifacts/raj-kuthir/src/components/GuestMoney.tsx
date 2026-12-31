import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  attachPayment,
  getBookingCharges,
  getBookingPayments,
  getUnmatchedPayments,
  ignorePayment,
  recordBookingPayment,
  removeBookingCharge,
  removeBookingPayment,
  saveBookingCharge,
  type BookingCharge,
  type PaymentMethod,
} from '@workspace/admin-client';

import { rupees } from '@/lib/guest-file';

const METHODS: { value: PaymentMethod; label: string }[] = [
  { value: 'upi', label: 'Direct UPI' },
  { value: 'razorpay', label: 'Razorpay' },
  { value: 'bank', label: 'Bank transfer' },
  { value: 'ota', label: 'OTA payout' },
  { value: 'cash', label: 'Cash' },
];
const methodLabel = (m: string) => METHODS.find((x) => x.value === m)?.label ?? m;
const day = (iso: string) => new Date(iso + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
const indiaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

const btn =
  'min-h-11 rounded-lg px-3 py-2 text-sm font-semibold transition-colors duration-300 active:translate-y-px disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary';
const primaryBtn = btn + ' bg-primary text-primary-foreground hover:bg-primary/90';
const quietBtn = btn + ' border border-border text-foreground hover:bg-muted';
const field =
  'w-full rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/30';

/**
 * The Money part of the guest file: the stay total, each payment listed under
 * the booking, the balance, Razorpay payments from this guest's number that
 * aren't on a booking yet, and the owner's "Record payment" form.
 */
export function GuestMoney(props: {
  phone: string;
  booking: { id: string; reference: string | null; grossPaise: number | null; status: string } | null;
  quote: { totalPaise: number; advancePaise: number | null } | null;
  onChanged: () => void;
  onNotice: (text: string) => void;
}) {
  const { booking, phone } = props;
  const live = booking && booking.status !== 'cancelled' ? booking : null;
  const queryClient = useQueryClient();
  const [recording, setRecording] = useState(false);
  const [form, setForm] = useState({ amount: '', method: 'upi' as PaymentMethod, reference: '', paidOn: indiaToday() });

  const ledger = useQuery({
    queryKey: ['booking-ledger', live?.id],
    queryFn: () => getBookingPayments(live!.id),
    enabled: Boolean(live),
    retry: false,
  });
  const unmatched = useQuery({
    queryKey: ['unmatched-payments', phone],
    queryFn: () => getUnmatchedPayments(phone),
    retry: false,
  });

  // null: form closed. id null: a new charge.
  const [charge, setCharge] = useState<{ id: string | null; label: string; amount: string } | null>(null);
  const chargeList = useQuery({
    queryKey: ['booking-charges', live?.id],
    queryFn: () => getBookingCharges(live!.id),
    enabled: Boolean(live),
    retry: false,
  });

  const refreshAll = () => {
    void queryClient.invalidateQueries({ queryKey: ['booking-charges', live?.id] });
    void queryClient.invalidateQueries({ queryKey: ['booking-ledger', live?.id] });
    void queryClient.invalidateQueries({ queryKey: ['unmatched-payments'] });
    props.onChanged();
  };
  const fail = (error: unknown) => props.onNotice(error instanceof Error ? error.message : 'That did not save. Try again.');

  const record = useMutation({
    mutationFn: () =>
      recordBookingPayment(live!.id, {
        amountRupees: Number(form.amount.replace(/[,₹\s]/g, '')),
        method: form.method,
        reference: form.reference.trim() || undefined,
        paidOn: form.paidOn,
      }),
    onSuccess: () => {
      props.onNotice(`Recorded ${rupees(Number(form.amount.replace(/[,₹\s]/g, '')) * 100)} on ${live?.reference ?? 'the booking'}.`);
      setForm({ amount: '', method: 'upi', reference: '', paidOn: indiaToday() });
      setRecording(false);
      refreshAll();
    },
    onError: fail,
  });
  const attach = useMutation({
    mutationFn: (paymentId: string) => attachPayment(paymentId, live!.id),
    onSuccess: () => {
      props.onNotice(`Added to ${live?.reference ?? 'the booking'}.`);
      refreshAll();
    },
    onError: fail,
  });
  const ignore = useMutation({
    mutationFn: (paymentId: string) => ignorePayment(paymentId),
    onSuccess: () => {
      props.onNotice('Marked as not a stay payment.');
      refreshAll();
    },
    onError: fail,
  });

  const remove = useMutation({
    mutationFn: (paymentId: string) => removeBookingPayment(live!.id, paymentId),
    onSuccess: () => {
      props.onNotice('Payment removed. Nothing was sent to the guest.');
      refreshAll();
    },
    onError: fail,
  });

  const saveCharge = useMutation({
    mutationFn: () => saveBookingCharge(live!.id, charge!.id, { label: charge!.label, amountRupees: Number(charge!.amount.replace(/,/g, '')) }),
    onSuccess: () => {
      props.onNotice('Charge saved. Nothing was sent to the guest.');
      setCharge(null);
      refreshAll();
    },
    onError: fail,
  });
  const removeCharge = useMutation({
    mutationFn: (c: BookingCharge) => removeBookingCharge(live!.id, c.id),
    onSuccess: () => {
      props.onNotice('Charge removed. Nothing was sent to the guest.');
      setCharge(null);
      refreshAll();
    },
    onError: fail,
  });

  const loose = unmatched.data?.payments ?? [];
  const charges = chargeList.data?.charges ?? [];
  const chargesPaise = charges.reduce((sum, c) => sum + c.amountPaise, 0);
  const rows = ledger.data?.rows ?? [];
  const earlier = ledger.data?.earlierPaise ?? 0;
  const received = ledger.data?.receivedPaise ?? 0;
  const total = live?.grossPaise ?? null;
  const amountOk = /^\d[\d,]*$/.test(form.amount.trim()) && Number(form.amount.replace(/,/g, '')) > 0;
  const chargeRupees = charge && /^\d[\d,]*$/.test(charge.amount.trim()) ? Number(charge.amount.replace(/,/g, '')) : 0;
  const chargeOk = Boolean(charge?.label.trim()) && chargeRupees > 0;
  const nextTotal = total === null || !charge ? null : total - (charges.find((c) => c.id === charge.id)?.amountPaise ?? 0) + chargeRupees * 100;

  if (!live && !props.quote && !loose.length) return null;

  return (
    <section aria-labelledby="guest-file-money" className="space-y-3">
      <h4 id="guest-file-money" className="font-semibold">Money</h4>

      {loose.map((p) => (
        <div key={p.id} className="space-y-2 rounded-lg border border-amber/40 p-3">
          <p className="text-pretty">
            <strong className="font-semibold">{rupees(p.amountPaise)}</strong> came in on Razorpay on {day(p.paidOn)} from this number and isn't on a booking yet.
          </p>
          <div className="flex flex-wrap gap-2">
            {live && (
              <button type="button" className={primaryBtn} disabled={attach.isPending} onClick={() => attach.mutate(p.id)}>
                Add to {live.reference ?? 'this booking'}
              </button>
            )}
            <button type="button" className={quietBtn} disabled={ignore.isPending} onClick={() => ignore.mutate(p.id)}>
              Not a stay payment
            </button>
          </div>
        </div>
      ))}

      {live ? (
        <table className="w-full">
          <tbody>
            {total != null && (
              <tr className="border-t border-muted">
                <td className="py-2">{charges.length ? 'Stay' : 'Stay total'}</td>
                <td className="py-2 text-right font-mono tabular-nums">{rupees(charges.length ? Math.max(total - chargesPaise, 0) : total)}</td>
              </tr>
            )}
            {charges.map((c) => (
              <tr key={c.id} className="border-t border-muted">
                <td className="py-2">
                  <span className="break-words">{c.label}</span>
                  <span className="mt-0.5 flex gap-4 text-xs font-semibold">
                    <button type="button" className="text-primary underline-offset-2 hover:underline" aria-label={`Edit the ${c.label} charge`} onClick={() => setCharge({ id: c.id, label: c.label, amount: String(c.amountPaise / 100) })}>
                      Edit
                    </button>
                    <button
                      type="button"
                      className="text-terracotta underline-offset-2 hover:underline disabled:opacity-50"
                      disabled={removeCharge.isPending}
                      aria-label={`Remove the ${c.label} charge`}
                      onClick={() => {
                        if (window.confirm(`Remove “${c.label}” (${rupees(c.amountPaise)})? It comes off the total. Nothing is sent to the guest.`)) removeCharge.mutate(c);
                      }}
                    >
                      Remove
                    </button>
                  </span>
                </td>
                <td className="py-2 text-right align-top font-mono tabular-nums">{rupees(c.amountPaise)}</td>
              </tr>
            ))}
            {charges.length > 0 && total != null && (
              <tr className="border-t border-foreground/60">
                <td className="py-2 font-semibold">Total</td>
                <td className="py-2 text-right font-mono font-medium tabular-nums">{rupees(total)}</td>
              </tr>
            )}
            {ledger.isLoading && (
              <tr className="border-t border-muted">
                <td colSpan={2} className="py-2"><div className="h-4 w-1/2 rounded bg-muted" aria-label="Loading payments" /></td>
              </tr>
            )}
            {earlier > 0 && (
              <tr className="border-t border-muted">
                <td className="py-2">Recorded earlier</td>
                <td className="py-2 text-right font-mono tabular-nums">−{rupees(earlier)}</td>
              </tr>
            )}
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-muted">
                <td className="py-2">
                  {methodLabel(r.method)} <span className="text-muted-foreground">· {day(r.paidOn)}{r.reference ? ` · ${r.reference}` : ''}</span>
                </td>
                <td className="py-2 text-right font-mono tabular-nums">
                  −{rupees(r.amountPaise)}
                  {r.source === 'owner' && (
                    <button
                      type="button"
                      className="ml-2 text-xs text-terracotta underline-offset-2 hover:underline disabled:opacity-50"
                      disabled={remove.isPending}
                      aria-label={`Remove the ${rupees(r.amountPaise)} ${methodLabel(r.method)} payment`}
                      onClick={() => {
                        if (window.confirm(`Remove this ${rupees(r.amountPaise)} ${methodLabel(r.method)} payment? It comes off the received amount. Nothing is sent to the guest.`)) remove.mutate(r.id);
                      }}
                    >
                      Remove
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {ledger.isSuccess && !rows.length && !earlier && (
              <tr className="border-t border-muted">
                <td colSpan={2} className="py-2 text-muted-foreground">No payments recorded yet.</td>
              </tr>
            )}
            {total != null && ledger.isSuccess && (
              <tr className="border-t border-foreground/60">
                <td className="py-2 font-semibold">Balance</td>
                <td className="py-2 text-right font-mono font-medium tabular-nums">{rupees(Math.max(total - received, 0))}</td>
              </tr>
            )}
          </tbody>
        </table>
      ) : props.quote ? (
        <table className="w-full">
          <tbody>
            <tr className="border-t border-muted">
              <td className="py-2">Quoted</td>
              <td className="py-2 text-right font-mono tabular-nums">{rupees(props.quote.totalPaise)}</td>
            </tr>
            <tr className="border-t border-foreground/60">
              <td className="py-2 font-semibold">Advance asked</td>
              <td className="py-2 text-right font-mono font-medium tabular-nums">{rupees(props.quote.advancePaise)}</td>
            </tr>
          </tbody>
        </table>
      ) : null}
      {ledger.isError && <p className="text-sm text-terracotta">Couldn't load the payments. Refresh to try again.</p>}

      {chargeList.isError && <p className="text-sm text-terracotta">Couldn't load the extra charges. Refresh to try again.</p>}

      {live && !recording && !charge && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className={primaryBtn} onClick={() => setCharge({ id: null, label: '', amount: '' })}>
            Add charge
          </button>
          <button type="button" className={quietBtn} onClick={() => setRecording(true)}>
            Record payment
          </button>
        </div>
      )}
      {live && charge && (
        <form
          className="space-y-3 border-t border-muted pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (chargeOk && !saveCharge.isPending) saveCharge.mutate();
          }}
        >
          <label className="block">
            <span className="mb-1 block text-xs text-muted-foreground">What it is for (the guest sees this)</span>
            <input autoFocus maxLength={60} value={charge.label} onChange={(e) => setCharge({ ...charge, label: e.target.value })} className={field} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-muted-foreground">Amount (₹)</span>
            <input inputMode="numeric" value={charge.amount} onChange={(e) => setCharge({ ...charge, amount: e.target.value })} className={field + ' font-mono'} />
          </label>
          <p className="text-xs text-muted-foreground">
            {chargeOk && nextTotal !== null ? `Total becomes ${rupees(nextTotal)} and balance ${rupees(Math.max(nextTotal - received, 0))}. ` : ''}
            The confirmation, invoice and payment link use the new figure. Nothing is sent to the guest.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={primaryBtn} disabled={!chargeOk || saveCharge.isPending}>
              {saveCharge.isPending ? 'Saving…' : `${charge.id ? 'Save' : 'Add'}${chargeRupees ? ` ₹${chargeRupees.toLocaleString('en-IN')}` : ' charge'}`}
            </button>
            <button type="button" className={quietBtn} onClick={() => setCharge(null)}>Cancel</button>
          </div>
        </form>
      )}
      {live && recording && (
        <form
          className="space-y-3 border-t border-muted pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (amountOk && !record.isPending) record.mutate();
          }}
        >
          <div className="grid grid-cols-2 gap-2">
            <label>
              <span className="mb-1 block text-xs text-muted-foreground">Amount (₹)</span>
              <input autoFocus inputMode="numeric" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} className={field + ' font-mono'} />
            </label>
            <label>
              <span className="mb-1 block text-xs text-muted-foreground">Paid by</span>
              <select value={form.method} onChange={(e) => setForm({ ...form, method: e.target.value as PaymentMethod })} className={field}>
                {METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </label>
            <label>
              <span className="mb-1 block text-xs text-muted-foreground">UTR or payment ID</span>
              <input value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} className={field + ' font-mono'} />
            </label>
            <label>
              <span className="mb-1 block text-xs text-muted-foreground">Paid on</span>
              <input type="date" max={indiaToday()} value={form.paidOn} onChange={(e) => setForm({ ...form, paidOn: e.target.value })} className={field} />
            </label>
          </div>
          <p className="text-xs text-muted-foreground">This adds to the booking's received amount. It sends nothing to the guest. A security deposit goes through Deposit paid, not here.</p>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={primaryBtn} disabled={!amountOk || record.isPending}>
              {record.isPending ? 'Saving…' : amountOk ? `Save ₹${Number(form.amount.replace(/,/g, '')).toLocaleString('en-IN')}` : 'Save payment'}
            </button>
            <button type="button" className={quietBtn} onClick={() => setRecording(false)}>Cancel</button>
          </div>
        </form>
      )}
    </section>
  );
}
