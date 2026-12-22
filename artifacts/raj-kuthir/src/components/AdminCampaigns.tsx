import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';

import { adminFetch } from '@/lib/admin-api';

/**
 * WhatsApp offers to guests who agreed to hear from the homestay. The owner
 * writes a draft around a Meta-approved marketing template, sees who it would
 * reach and the exact message, and nothing goes out until Send is pressed
 * and confirmed. Sending is off entirely until WHATSAPP_CAMPAIGNS=on.
 */

type Counts = { queued: number; sent: number; failed: number; skipped: number };
type Campaign = {
  id: string;
  name: string;
  templateName: string;
  languageCode: string;
  body: string;
  params: string[];
  status: 'draft' | 'sending' | 'sent' | 'cancelled';
  createdAt: string;
  approvedAt: string | null;
  finishedAt: string | null;
  counts: Counts;
};
type AudienceView = {
  count: number;
  sample: string[];
  left: { noRecordedYes: number; optedOut: number; ota: number; staff: number };
};
type ListView = { enabled: boolean; firstNameMarker: string; campaigns: Campaign[]; audience: AudienceView };

const KEY = ['/api/admin/campaigns'];
const FIELD = 'w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none';
const PRIMARY = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-full bg-primary px-5 text-sm font-semibold text-primary-foreground disabled:opacity-50';
const QUIET = 'inline-flex min-h-11 items-center justify-center rounded-full border border-border px-4 text-sm font-semibold text-muted-foreground hover:border-primary hover:text-primary disabled:opacity-50';

function blanks(body: string): number {
  let max = 0;
  for (const m of body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)) max = Math.max(max, Number(m[1]));
  return max;
}

function render(body: string, params: string[], firstName: string, marker: string): string {
  return body.replace(/\{\{\s*(\d+)\s*\}\}/g, (whole, n) => {
    const value = params[Number(n) - 1];
    if (value === undefined || value === '') return whole;
    return value === marker ? firstName : value;
  });
}

function leftOut(a: AudienceView): string {
  const parts = [
    a.left.noRecordedYes && `${a.left.noRecordedYes} with no recorded yes`,
    a.left.optedOut && `${a.left.optedOut} opted out`,
    a.left.ota && `${a.left.ota} who booked through an OTA`,
    a.left.staff && `${a.left.staff} staff`,
  ].filter(Boolean);
  return parts.length ? `Left out: ${parts.join(', ')}.` : '';
}

const STATUS_LABEL: Record<Campaign['status'], string> = {
  draft: 'Draft',
  sending: 'Sending',
  sent: 'Sent',
  cancelled: 'Stopped',
};

export function AdminCampaigns({ enabled }: { enabled: boolean }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: KEY, queryFn: () => adminFetch<ListView>('/api/admin/campaigns'), enabled, refetchInterval: 60_000 });
  const refresh = () => qc.invalidateQueries({ queryKey: KEY });

  const data = list.data;
  if (list.isLoading) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (!data) return <p className="text-sm text-[#A65E45]">Could not load offers.</p>;

  const sampleName = data.audience.sample[0] ?? 'Riya';

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-border bg-card p-5 text-sm">
        <p className="text-foreground">
          <span className="font-semibold">{data.audience.count}</span> guest{data.audience.count === 1 ? '' : 's'} would get an offer now.
        </p>
        <p className="mt-1 text-[13px] text-muted-foreground">
          {leftOut(data.audience)} Mark guests as agreed on the Guests page once they have said yes.
        </p>
        {!data.enabled && (
          <p className="mt-3 text-[13px] text-[#8A6320]">
            Sending is switched off. You can write drafts now. To send, set WHATSAPP_CAMPAIGNS=on in Railway.
          </p>
        )}
      </div>

      <NewCampaign marker={data.firstNameMarker} sampleName={sampleName} onSaved={refresh} />

      {data.campaigns.length === 0 ? (
        <p className="text-sm text-muted-foreground">No offers yet.</p>
      ) : (
        <ul className="space-y-3">
          {data.campaigns.map((c) => (
            <CampaignCard key={c.id} campaign={c} view={data} onChange={refresh} />
          ))}
        </ul>
      )}
    </div>
  );
}

function NewCampaign({ marker, sampleName, onSaved }: { marker: string; sampleName: string; onSaved: () => void }) {
  const [name, setName] = useState('');
  const [templateName, setTemplateName] = useState('');
  const [languageCode, setLanguageCode] = useState('en');
  const [body, setBody] = useState('');
  const [params, setParams] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const count = blanks(body);
  const filled = useMemo(() => Array.from({ length: count }, (_, i) => params[i] ?? (i === 0 ? marker : '')), [count, params, marker]);

  const save = useMutation({
    mutationFn: () =>
      adminFetch<{ id: string }>('/api/admin/campaigns', {
        method: 'POST',
        body: JSON.stringify({ name, templateName, languageCode, body, params: filled }),
      }),
    onSuccess: () => {
      setName('');
      setTemplateName('');
      setBody('');
      setParams([]);
      setError(null);
      onSaved();
    },
    onError: (e: unknown) => setError(e instanceof Error ? e.message : 'Could not save the draft.'),
  });

  const setParam = (i: number, value: string) => {
    const next = [...filled];
    next[i] = value;
    setParams(next);
  };

  return (
    <details className="rounded-2xl border border-border bg-card p-5">
      <summary className="cursor-pointer text-sm font-semibold text-primary">New offer</summary>
      <div className="mt-4 grid gap-4 md:grid-cols-2">
        <div className="space-y-3">
          <label className="block text-[13px] text-muted-foreground">
            Name, for you
            <input className={`${FIELD} mt-1`} value={name} onChange={(e) => setName(e.target.value)} placeholder="Poush Mela weekend" />
          </label>
          <label className="block text-[13px] text-muted-foreground">
            Template name, exactly as in WhatsApp Manager
            <input className={`${FIELD} mt-1 font-mono-ui`} value={templateName} onChange={(e) => setTemplateName(e.target.value.trim())} placeholder="rk_offer_poush" />
          </label>
          <label className="block text-[13px] text-muted-foreground">
            Language code
            <input className={`${FIELD} mt-1 font-mono-ui`} value={languageCode} onChange={(e) => setLanguageCode(e.target.value.trim())} />
          </label>
          <label className="block text-[13px] text-muted-foreground">
            Message text, as Meta approved it
            <textarea className={`${FIELD} mt-1 min-h-28`} value={body} onChange={(e) => setBody(e.target.value)} placeholder={'Hi {{1}}, Poush Mela is on 23–28 Dec. Book direct for {{2}} off.'} />
          </label>
          {filled.map((value, i) => {
            const isName = value === marker;
            return (
              <div key={i} className="grid gap-2 sm:grid-cols-[auto_1fr] sm:items-center">
                <select
                  className={FIELD}
                  aria-label={`What fills {{${i + 1}}}`}
                  value={isName ? 'name' : 'text'}
                  onChange={(e) => setParam(i, e.target.value === 'name' ? marker : '')}
                >
                  <option value="name">{`{{${i + 1}}}`}: guest's first name</option>
                  <option value="text">{`{{${i + 1}}}`}: fixed text</option>
                </select>
                {!isName && (
                  <input className={FIELD} aria-label={`Text for {{${i + 1}}}`} value={value} onChange={(e) => setParam(i, e.target.value)} />
                )}
              </div>
            );
          })}
        </div>
        <div>
          <p className="text-[13px] text-muted-foreground">What {sampleName} would read</p>
          <p className="mt-1 whitespace-pre-wrap rounded-xl bg-primary/10 p-4 text-sm text-foreground">
            {body ? render(body, filled, sampleName, marker) : 'The message appears here as you type.'}
          </p>
          {error && <p className="mt-3 text-[13px] text-[#A65E45]">{error}</p>}
          <button type="button" className={`${PRIMARY} mt-4`} disabled={save.isPending} onClick={() => save.mutate()}>
            {save.isPending && <Loader2 size={14} className="animate-spin" />}
            Save draft
          </button>
          <p className="mt-2 text-[12px] text-muted-foreground">Saving sends nothing.</p>
        </div>
      </div>
    </details>
  );
}

function CampaignCard({ campaign: c, view, onChange }: { campaign: Campaign; view: ListView; onChange: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const total = c.counts.queued + c.counts.sent + c.counts.failed + c.counts.skipped;
  const sampleName = view.audience.sample[0] ?? 'Riya';

  const send = useMutation({
    mutationFn: () =>
      adminFetch(`/api/admin/campaigns/${c.id}/send`, { method: 'POST', body: JSON.stringify({ recipients: view.audience.count }) }),
    onSuccess: () => {
      setConfirming(false);
      setError(null);
      onChange();
    },
    onError: (e: unknown) => {
      setConfirming(false);
      setError(e instanceof Error ? e.message : 'Could not start sending.');
      onChange();
    },
  });
  const stop = useMutation({
    mutationFn: () => adminFetch(`/api/admin/campaigns/${c.id}/cancel`, { method: 'POST' }),
    onSuccess: onChange,
  });
  const remove = useMutation({
    mutationFn: () => adminFetch(`/api/admin/campaigns/${c.id}`, { method: 'DELETE' }),
    onSuccess: onChange,
  });

  return (
    <li className="rounded-2xl border border-border bg-card p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-serif text-lg text-primary">{c.name}</h3>
        <span className="text-[12px] font-semibold uppercase tracking-[.08em] text-muted-foreground">{STATUS_LABEL[c.status]}</span>
      </div>
      <p className="mt-1 font-mono-ui text-[12px] text-muted-foreground">{c.templateName}</p>
      <p className="mt-3 whitespace-pre-wrap rounded-xl bg-primary/10 p-4 text-sm text-foreground">
        {render(c.body, c.params, sampleName, view.firstNameMarker)}
      </p>

      {c.status !== 'draft' && (
        <p className="mt-3 text-[13px] text-muted-foreground">
          {c.counts.sent} of {total} sent
          {c.counts.queued ? `, ${c.counts.queued} still to go (9 am to 9 pm only)` : ''}
          {c.counts.failed ? `, ${c.counts.failed} failed` : ''}
          {c.counts.skipped ? `, ${c.counts.skipped} skipped` : ''}.
        </p>
      )}
      {error && <p className="mt-3 text-[13px] text-[#A65E45]">{error}</p>}

      <div className="mt-4 flex flex-wrap gap-2">
        {c.status === 'draft' && !confirming && (
          <>
            <button
              type="button"
              className={PRIMARY}
              disabled={!view.enabled || view.audience.count === 0}
              onClick={() => setConfirming(true)}
            >
              Send to {view.audience.count} guest{view.audience.count === 1 ? '' : 's'}
            </button>
            <button type="button" className={QUIET} disabled={remove.isPending} onClick={() => remove.mutate()}>
              Delete draft
            </button>
          </>
        )}
        {c.status === 'draft' && confirming && (
          <div className="w-full rounded-xl border border-[#8A6320]/40 bg-[#8A6320]/5 p-4">
            <p className="text-sm text-foreground">
              Send this offer to {view.audience.count} guest{view.audience.count === 1 ? '' : 's'}? Meta charges for each marketing message, and a sent message can't be taken back.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" className={PRIMARY} disabled={send.isPending} onClick={() => send.mutate()}>
                {send.isPending && <Loader2 size={14} className="animate-spin" />}
                Yes, send to {view.audience.count}
              </button>
              <button type="button" className={QUIET} onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {c.status === 'sending' && (
          <button type="button" className={QUIET} disabled={stop.isPending} onClick={() => stop.mutate()}>
            Stop sending
          </button>
        )}
      </div>
    </li>
  );
}
