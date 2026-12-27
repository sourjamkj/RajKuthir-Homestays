import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { adminFetch } from '@/lib/admin-api';

type Entry = { id: string; topic: string; fact: string; status: 'pending' | 'approved' | 'rejected'; source: string; createdAt: string; approvedAt?: string; reviewBy?: string; kind?: 'manual' | 'mined'; evidenceCount?: number; scope?: 'guest' | 'owner_strategy' };
type Response = { entries: Entry[] };
type Metrics = { days: number; guests: number; handoffs: number; quotes: number; converted: number; handoffRatePct: number | null; quoteToBookingPct: number | null; quoteAccuracyPct: number | null };
const show = (v: number | null) => v === null ? 'n/a' : v + '%';

export function AdminWhatsAppKnowledge({ enabled }: { enabled: boolean }) {
  const client = useQueryClient();
  const [topic, setTopic] = useState('');
  const [fact, setFact] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [scopeFilter, setScopeFilter] = useState<'all' | 'guest' | 'owner_strategy'>('all');
  const query = useQuery({ queryKey: ['wa-business-knowledge', scopeFilter], queryFn: () => adminFetch<Response>('/api/admin/whatsapp/knowledge?scope=' + (scopeFilter === 'all' ? '' : scopeFilter)), enabled, retry: false });
  const metrics = useQuery({ queryKey: ['wa-hermes-metrics'], queryFn: () => adminFetch<Metrics>('/api/admin/whatsapp/metrics?days=30'), enabled, retry: false });
  const refresh = () => client.invalidateQueries({ queryKey: ['wa-business-knowledge'] });
  const create = useMutation({
    mutationFn: () => adminFetch('/api/admin/whatsapp/knowledge/candidates', { method: 'POST', body: JSON.stringify({ topic, fact, source: 'Owner console' }) }),
    onSuccess: () => { setTopic(''); setFact(''); setNotice('Candidate saved for review. It is not active until approved.'); refresh(); },
    onError: e => setNotice(e instanceof Error ? e.message : 'Could not save candidate.'),
  });
  const review = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: 'approve' | 'reject' | 'reconfirm' }) => adminFetch('/api/admin/whatsapp/knowledge/' + encodeURIComponent(id) + '/' + decision, { method: 'POST', body: '{}' }),
    onSuccess: (_data, vars) => { setNotice(vars.decision === 'approve' ? 'Approved. Hermes can retrieve this fact in future replies. Any older answer on the same topic was retired.' : vars.decision === 'reconfirm' ? 'Reconfirmed for another 6 months.' : 'Candidate rejected.'); refresh(); },
    onError: e => setNotice(e instanceof Error ? e.message : 'Could not review candidate.'),
  });
  const mine = useMutation({
    mutationFn: () => adminFetch<{ proposed: number; updated: number }>('/api/admin/whatsapp/knowledge/mine', { method: 'POST', body: '{}' }),
    onSuccess: r => { setNotice(r.proposed + r.updated ? `Found ${r.proposed} new and ${r.updated} updated suggestions below. Nothing is active until you approve it.` : 'No new suggestions yet. A topic needs at least 2 of your replies.'); refresh(); },
    onError: e => setNotice(e instanceof Error ? e.message : 'Could not scan replies.'),
  });
  const entries = query.data?.entries ?? [];
  const filteredEntries = entries.filter(e => scopeFilter === 'all' || e.scope === scopeFilter);
  return <section className="space-y-4">
    <div><h3 className="font-serif text-xl text-primary">Agent knowledge</h3><p className="mt-1 text-sm text-muted-foreground">Only owner-approved facts are returned to Hermes. New corrections remain pending until reviewed.</p></div>
    <button disabled={mine.isPending} onClick={() => mine.mutate()} className="w-fit rounded-full border border-border px-4 py-2 text-xs font-bold disabled:opacity-50">{mine.isPending ? 'Scanning…' : 'Suggest from my past replies'}</button>
    {metrics.data && <p className="rounded-xl border border-border p-3 text-xs text-muted-foreground">Last 30 days: {metrics.data.guests} guests wrote, {metrics.data.handoffs} needed you (handoff rate {show(metrics.data.handoffRatePct)}). {metrics.data.quotes} quotes sent, {metrics.data.converted} became bookings ({show(metrics.data.quoteToBookingPct)}); final price matched the quote {show(metrics.data.quoteAccuracyPct)} of the time.</p>}
    {notice && <p role="status" className="rounded-xl bg-secondary p-3 text-sm">{notice}</p>}
    <div className="flex flex-wrap gap-2 text-xs">
      <button
        type="button"
        onClick={() => setScopeFilter('all')}
        className={`rounded-full border border-border px-3 py-1 font-bold ${scopeFilter === 'all' ? 'bg-primary text-primary-foreground' : 'bg-background text-primary'}`}>All</button>
      <button
        type="button"
        onClick={() => setScopeFilter('guest')}
        className={`rounded-full border border-border px-3 py-1 font-bold ${scopeFilter === 'guest' ? 'bg-primary text-primary-foreground' : 'bg-background text-primary'}`}>Guest-facing</button>
      <button
        type="button"
        onClick={() => setScopeFilter('owner_strategy')}
        className={`rounded-full border border-border px-3 py-1 font-bold ${scopeFilter === 'owner_strategy' ? 'bg-primary text-primary-foreground' : 'bg-background text-primary'}`}>Owner strategy</button>
    </div>
    <form className="grid gap-2 rounded-xl border border-border p-3" onSubmit={e => { e.preventDefault(); if (topic.trim() && fact.trim()) create.mutate(); }}>
      <label className="text-xs font-semibold">Topic</label>
      <input value={topic} onChange={e => setTopic(e.target.value)} maxLength={100} required className="rounded-lg border border-border bg-background px-3 py-2 text-sm" placeholder="e.g. Pet policy" />
      <label className="text-xs font-semibold">Business fact / correction</label>
      <textarea value={fact} onChange={e => setFact(e.target.value)} maxLength={2000} required rows={3} className="rounded-lg border border-border bg-background px-3 py-2 text-sm" placeholder="Write the exact approved policy…" />
      <button disabled={create.isPending || !topic.trim() || !fact.trim()} className="w-fit rounded-full bg-primary px-4 py-2 text-xs font-bold text-primary-foreground disabled:opacity-50">{create.isPending ? 'Saving…' : 'Save as pending candidate'}</button>
    </form>
    {query.isLoading && <p className="text-sm text-muted-foreground">Loading knowledge…</p>}
    {query.isError && <p className="text-sm text-destructive">Could not load knowledge candidates.</p>}
    <div className="space-y-3">{filteredEntries.map(entry => <article key={entry.id} className="rounded-xl border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="font-semibold text-sm text-primary">{entry.topic}</h4><span className="rounded-full bg-secondary px-2 py-1 text-[10px] font-bold uppercase">{entry.kind === 'mined' ? `learned · ${entry.evidenceCount ?? 0} replies · ` : ''}{entry.status}{entry.scope === 'owner_strategy' ? ' · owner strategy' : ''}</span></div>
      <p className="mt-2 whitespace-pre-wrap text-sm">{entry.fact || 'Hermes has no answer yet. Reply to its Telegram message with the answer.'}</p>
      <p className="mt-2 text-[11px] text-muted-foreground">Source: {entry.source}</p>
      {entry.status === 'approved' && entry.reviewBy && <p className="mt-2 text-[11px] text-muted-foreground">{Date.parse(entry.reviewBy) <= Date.now() ? 'Review overdue: Hermes no longer uses this fact.' : 'Review by ' + entry.reviewBy.slice(0, 10)} <button disabled={review.isPending} onClick={() => review.mutate({ id: entry.id, decision: 'reconfirm' })} className="ml-2 rounded-full border border-border px-2 py-0.5 font-bold">Still correct</button></p>}
      {entry.status === 'pending' && <div className="mt-3 flex gap-2">
        <button disabled={review.isPending || !entry.fact} onClick={() => review.mutate({ id: entry.id, decision: 'approve' })} className="rounded-full bg-primary px-3 py-1.5 text-xs font-bold text-primary-foreground disabled:opacity-50">Approve</button>
        <button disabled={review.isPending} onClick={() => review.mutate({ id: entry.id, decision: 'reject' })} className="rounded-full border border-border px-3 py-1.5 text-xs font-bold">Reject</button>
      </div>}
    </article>)}</div>
  </section>;
}
