import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminFetch } from '@/lib/admin-api';
import { getCollabOffers, getCollabTrace, reviewCollabOfferApi, type CollabOffer, type CollabTraceLine } from '@workspace/admin-client';

/**
 * Collaborator codes: create one with its conditions (like a BookMyShow offer), see its uses, switch it off.
 * The refundable deposit is never part of a code.
 */
type Coupon = {
  id: string; code: string; label: string; kind: 'percent' | 'nightly' | 'free'; value: number;
  minNights: number; maxNights: number | null; allowPets: boolean; weekdaysOnly: boolean;
  stayFrom: string | null; stayTo: string | null; hermesAllowed: boolean; maxUses: number; expiresOn: string | null;
  active: boolean; cafeDinner: boolean; used: number; references: string[]; deliverablesReceived: boolean; posts: string[];
};

const KEY = ['/api/admin/coupons'];
const COLLABS_KEY = ['/api/admin/collab/offers'];
const TRACE_KEY = ['/api/admin/collab/trace'];
const FLOOR_RUPEES = 2900;
const input = 'mt-1 block rounded-lg border border-border bg-background px-3 py-2 text-primary';
const empty = { label: '', kind: 'percent', value: '20', minNights: '2', maxNights: '', allowPets: false, weekdaysOnly: false, stayFrom: '', stayTo: '', hermesAllowed: false, maxUses: '1', expiresOn: '', cafeDinner: true };

const summary = (c: Coupon) =>
  [
    c.kind === 'free' ? 'Free stay' : c.kind === 'percent' ? `${c.value}% off the whole bill` : `₹${c.value / 100}/night room rate`,
    `${c.minNights}${c.maxNights ? `–${c.maxNights}` : '+'} nights`,
    c.allowPets ? 'pets ok' : 'no pets',
    c.weekdaysOnly ? 'Sun–Thu nights' : null,
    c.stayFrom || c.stayTo ? `stays ${c.stayFrom ?? '…'} to ${c.stayTo ?? '…'}` : null,
    c.cafeDinner ? 'free Cafe Soi dinner' : 'no free dinner',
    c.hermesAllowed ? 'website + WhatsApp' : 'website only',
    c.expiresOn ? `use by ${c.expiresOn}` : null,
    'never on peak dates',
  ].filter(Boolean).join(' · ');

export function AdminCoupons() {
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: KEY, queryFn: () => adminFetch<{ coupons: Coupon[] }>('/api/admin/coupons') });
  const collabs = useQuery({ queryKey: COLLABS_KEY, queryFn: getCollabOffers });
  const trace = useQuery({ queryKey: TRACE_KEY, queryFn: getCollabTrace });
  const [form, setForm] = useState(empty);
  const [made, setMade] = useState<Coupon | null>(null);
  const [collabNotice, setCollabNotice] = useState<string | null>(null);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: KEY });
    void queryClient.invalidateQueries({ queryKey: COLLABS_KEY });
    void queryClient.invalidateQueries({ queryKey: TRACE_KEY });
  };
  const reviewCollab = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'approve' | 'reject' }) => reviewCollabOfferApi(id, action),
    onSuccess: (res) => {
      setCollabNotice(res.text);
      refresh();
    },
    onError: (err) => setCollabNotice(err instanceof Error ? err.message : 'Collab action failed.'),
  });

  const create = useMutation({
    mutationFn: () =>
      adminFetch<Coupon>('/api/admin/coupons', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          value: form.kind === 'nightly' ? Number(form.value) * 100 : Number(form.value),
          maxNights: form.maxNights || null,
          stayFrom: form.stayFrom || null, stayTo: form.stayTo || null, expiresOn: form.expiresOn || null,
        }),
      }),
    onSuccess: (coupon) => { setMade(coupon); setForm(empty); refresh(); },
  });
  const toggle = useMutation({
    mutationFn: (c: Coupon) => adminFetch(`/api/admin/coupons/${c.id}/active`, { method: 'POST', body: JSON.stringify({ active: !c.active }) }),
    onSuccess: refresh,
  });
  const dinner = useMutation({
    mutationFn: (c: Coupon) => adminFetch(`/api/admin/coupons/${c.id}/cafe-dinner`, { method: 'POST', body: JSON.stringify({ cafeDinner: !c.cafeDinner }) }),
    onSuccess: refresh,
  });
  const received = useMutation({
    mutationFn: (c: Coupon) => adminFetch(`/api/admin/coupons/${c.id}/deliverables-received`, { method: 'POST' }),
    onSuccess: refresh,
  });

  const posts = useMutation({
    mutationFn: ({ id, text }: { id: string; text: string }) => adminFetch(`/api/admin/coupons/${id}/posts`, { method: 'POST', body: JSON.stringify({ posts: text }) }),
    onSuccess: refresh,
  });

  const set = (patch: Partial<typeof empty>) => setForm({ ...form, ...patch });
  const belowFloor = form.kind === 'nightly' && Number(form.value) > 0 && Number(form.value) < FLOOR_RUPEES;

  return (
    <details id="collab-codes" className="mt-4 rounded-2xl border border-border bg-card p-4" data-testid="card-coupons">
      <summary className="cursor-pointer text-sm font-bold text-primary">Collaborator codes</summary>
      <form onSubmit={(e) => { e.preventDefault(); create.mutate(); }} className="mt-3 flex flex-wrap items-end gap-3 text-[12px] text-muted-foreground">
        <label>Label (who it is for)<input value={form.label} onChange={(e) => set({ label: e.target.value })} className={`${input} w-44`} data-testid="input-coupon-label" /></label>
        <label>Discount
          <select value={form.kind} onChange={(e) => set({ kind: e.target.value })} className={input} data-testid="select-coupon-kind">
            <option value="percent">Percent off the whole bill</option>
            <option value="nightly">Fixed room rate per night</option>
            <option value="free">Free stay</option>
          </select>
        </label>
        {form.kind !== 'free' && (
          <label>{form.kind === 'percent' ? 'Percent' : '₹ per night'}<input type="number" min={1} value={form.value} onChange={(e) => set({ value: e.target.value })} className={`${input} w-24`} /></label>
        )}
        <label>Min nights<input type="number" min={1} value={form.minNights} onChange={(e) => set({ minNights: e.target.value })} className={`${input} w-20`} /></label>
        <label>Max nights<input type="number" min={1} value={form.maxNights} onChange={(e) => set({ maxNights: e.target.value })} className={`${input} w-20`} /></label>
        <label>Uses<input type="number" min={1} value={form.maxUses} onChange={(e) => set({ maxUses: e.target.value })} className={`${input} w-20`} /></label>
        <label>Stays from<input type="date" value={form.stayFrom} onChange={(e) => set({ stayFrom: e.target.value })} className={input} /></label>
        <label>Stays until (check-out)<input type="date" value={form.stayTo} onChange={(e) => set({ stayTo: e.target.value })} className={input} /></label>
        <label>Use code by<input type="date" value={form.expiresOn} onChange={(e) => set({ expiresOn: e.target.value })} className={input} /></label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={form.allowPets} onChange={(e) => set({ allowPets: e.target.checked })} />Pets allowed</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={form.weekdaysOnly} onChange={(e) => set({ weekdaysOnly: e.target.checked })} />Sun–Thu nights only</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={form.hermesAllowed} onChange={(e) => set({ hermesAllowed: e.target.checked })} />Also usable on WhatsApp (Hermes)</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={form.cafeDinner} onChange={(e) => set({ cafeDinner: e.target.checked })} data-testid="input-coupon-dinner" />Free Cafe Soi dinner</label>
        <button type="submit" disabled={create.isPending} className="rounded-full bg-primary px-4 py-2 text-[11px] font-bold uppercase tracking-[.08em] text-primary-foreground disabled:opacity-50" data-testid="button-coupon-create">Create code</button>
        {belowFloor && <p className="w-full text-[#A65E45]" role="status">This rate is below your ₹{FLOOR_RUPEES}/night floor. Codes may go under it, so check it is what you mean.</p>}
        <p className="w-full">Never valid on peak dates. The ₹2,500 refundable deposit is always required and no code can waive it. Percent takes off the whole bill; a rate caps the room price per night (extra guests and pets stay at list).</p>
        {create.isError && <p className="w-full text-[#A65E45]" role="alert">{(create.error as Error).message}</p>}
      </form>
      {made && (
        <p className="mt-3 rounded-xl bg-secondary p-3 text-[13px] text-primary" role="status" data-testid="text-coupon-made">
          Created for {made.label}: <strong className="select-all text-base tracking-wider">{made.code}</strong>
        </p>
      )}
      <ul className="mt-4 space-y-2">
        {list.data?.coupons.map((c) => (
          <li key={c.id} className="rounded-xl border border-border p-3 text-[12px] text-muted-foreground" data-testid={`row-coupon-${c.code}`}>
            <div className="flex flex-wrap items-center gap-2">
              <strong className="select-all text-sm tracking-wider text-primary">{c.code}</strong>
              <span>{c.label}</span>
              <span className="ml-auto">{c.used}/{c.maxUses} used</span>
              <button type="button" onClick={() => toggle.mutate(c)} className="rounded-full border border-border px-3 py-1 text-[11px] font-bold uppercase tracking-[.08em] text-primary">
                {c.active ? 'Switch off' : 'Switch on'}
              </button>
            </div>
            <p className="mt-1">{c.active ? '' : 'OFF · '}{summary(c)}</p>
            <label className="mt-1 inline-flex items-center gap-2">
              <input type="checkbox" checked={c.cafeDinner} disabled={dinner.isPending} onChange={() => dinner.mutate(c)} data-testid={`input-dinner-${c.code}`} />
              Free Cafe Soi dinner
            </label>
            <form className="mt-2" onSubmit={(e) => { e.preventDefault(); posts.mutate({ id: c.id, text: String(new FormData(e.currentTarget).get('posts')) }); }}>
              <label className="block">Agreed posts, one per line (the guest sees these)
                <textarea key={c.posts.join()} name="posts" defaultValue={c.posts.join('\n')} rows={c.posts.length + 1} maxLength={500} className={`${input} block w-full`} data-testid={`input-posts-${c.code}`} />
              </label>
              <button type="submit" disabled={posts.isPending} className="mt-1 rounded-full border border-border px-3 py-1 text-[11px] font-bold uppercase tracking-[.08em] text-primary disabled:opacity-50" data-testid={`button-posts-save-${c.code}`}>Save posts</button>
              {posts.isError && posts.variables?.id === c.id && <p className="mt-1 text-[#A65E45]" role="alert">{(posts.error as Error).message}</p>}
              {posts.isSuccess && posts.variables?.id === c.id && <span className="ml-2" role="status">Saved</span>}
            </form>
            {dinner.isError && dinner.variables?.id === c.id && <p className="mt-1 text-[#A65E45]" role="alert">{(dinner.error as Error).message}</p>}
            {c.references.length > 0 && (
              <p className="mt-1 flex flex-wrap items-center gap-2">
                Bookings: {c.references.join(', ')}
                {c.deliverablesReceived ? (
                  <span className="ml-auto" data-testid={`text-posts-received-${c.code}`}>Posts received</span>
                ) : (
                  <button type="button" onClick={() => received.mutate(c)} disabled={received.isPending} className="ml-auto rounded-full border border-border px-3 py-1 text-[11px] font-bold uppercase tracking-[.08em] text-primary disabled:opacity-50" data-testid={`button-posts-received-${c.code}`}>
                    Posts received
                  </button>
                )}
              </p>
            )}
          </li>
        ))}
        {list.data?.coupons.length === 0 && <li className="text-[12px] text-muted-foreground">No codes yet.</li>}
      </ul>

      <div className="mt-5 border-t border-border pt-4" data-testid="card-collab-offers">
        <p className="text-xs font-bold uppercase tracking-[.08em] text-muted-foreground">Creator collaboration requests</p>
        {collabNotice && <p className="mt-2 rounded-lg bg-secondary p-2.5 text-[12px] text-primary" role="status">{collabNotice}</p>}
        <ul className="mt-3 space-y-2">
          {(collabs.data?.offers ?? []).map((o: CollabOffer) => (
            <li key={o.id} className="rounded-xl border border-border p-3 text-[12px] text-muted-foreground">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="text-sm text-primary">{o.handle}</strong>
                <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-bold uppercase text-primary">{o.channel}</span>
                <span className="rounded-full bg-background px-2 py-0.5 text-[10px] font-bold uppercase">{o.status}</span>
                {o.couponCode && <strong className="ml-auto select-all text-primary">{o.couponCode}</strong>}
              </div>
              <p className="mt-1">Insights: {o.insightsSummary}</p>
              <p className="mt-0.5">Proposal: {o.proposedKind === 'free' ? `Free up to ${o.maxNights ?? o.minNights} nights` : o.proposedKind === 'percent' ? `${o.proposedValue}% off bill` : `₹${o.proposedValue / 100}/night`} · {o.rationale}</p>
              {o.sendError && <p className="mt-1 text-[#A65E45]">{o.sendError}</p>}
              {o.offerText && <pre className="mt-2 whitespace-pre-wrap rounded-lg bg-secondary/50 p-2 text-[11px] text-primary">{o.offerText}</pre>}
              {o.status === 'pending' && (
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    disabled={reviewCollab.isPending}
                    onClick={() => reviewCollab.mutate({ id: o.id, action: 'approve' })}
                    className="rounded-full bg-primary px-3 py-1 text-[10px] font-bold text-primary-foreground disabled:opacity-50"
                  >
                    Approve &amp; create code
                  </button>
                  <button
                    type="button"
                    disabled={reviewCollab.isPending}
                    onClick={() => reviewCollab.mutate({ id: o.id, action: 'reject' })}
                    className="rounded-full border border-border px-3 py-1 text-[10px] font-bold text-primary disabled:opacity-50"
                  >
                    Reject
                  </button>
                </div>
              )}
            </li>
          ))}
          {collabs.data?.offers.length === 0 && <li className="text-[12px] text-muted-foreground">No collaboration proposals yet.</li>}
        </ul>
      </div>

      <details className="mt-5 border-t border-border pt-4" data-testid="card-collab-trace">
        <summary className="cursor-pointer text-xs font-bold uppercase tracking-[.08em] text-muted-foreground">How creator chats were handled</summary>
        <ul className="mt-3 space-y-1.5">
          {(trace.data?.trace ?? []).map((t: CollabTraceLine, i: number) => (
            <li key={`${t.at}-${i}`} className="whitespace-pre-line text-[12px] text-muted-foreground">
              <span className="text-primary">{new Date(t.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</span>
              {' · '}{t.handle ?? `${t.channel} …${t.senderRef.slice(-4)}`} · {t.event}: {t.detail}
            </li>
          ))}
          {trace.data?.trace.length === 0 && <li className="text-[12px] text-muted-foreground">Nothing recorded yet.</li>}
        </ul>
      </details>
    </details>
  );
}
