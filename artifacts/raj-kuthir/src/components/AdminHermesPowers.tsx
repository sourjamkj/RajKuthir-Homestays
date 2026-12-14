import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminFetch } from '@/lib/admin-api';
import type { CollabCeilings, SettingsView } from '@workspace/admin-client';

/**
 * Grouped Hermes (WhatsApp + creator collabs + auto-convert), collab ceilings,
 * and Instagram settings behind a single admin password prompt.
 *
 * All toggle changes are collected locally and applied in ONE PATCH transaction
 * when the user clicks "Save changes". The admin password is entered once per
 * save session and covers every switch toggled in that session.
 */
const SETTINGS_KEY = ['/api/admin/settings'];
const NVIDIA_KEY = {
  set: 'set',
  missing: 'NOT set (add NVIDIA_API_KEY in Railway)',
  unknown: 'not reported yet (shows after the next guest message)',
} as const;

type HermesKey = 'hold' | 'offers' | 'autoConvert' | 'collab' | 'collabOffer' | 'takeover' | 'nemotron';
type HermesField = 'hermesHold' | 'hermesOffers' | 'hermesAutoConvert' | 'hermesCollab' | 'hermesCollabOffer' | 'waTakeoverHold' | 'hermesNemotron';

const HERMES_POWERS: Array<{ key: HermesKey; field: HermesField; label: string; note: string }> = [
  { key: 'hold', field: 'hermesHold', label: 'Hold dates and send a payment link', note: 'Off: Hermes quotes, then hands the guest to you to book.' },
  { key: 'offers', field: 'hermesOffers', label: 'Offer the direct-booking discount (up to 10%, off-peak)', note: 'Off: Hermes quotes the list price only.' },
  {
    key: 'autoConvert',
    field: 'hermesAutoConvert',
    label: 'Auto-reply old inbox chats and try to convert',
    note: 'Off by default (unticked). On: collabs get thanks + handle/Insights request only (never terms); leads get a nudge. Sends IG only inside 24h; WA/closed windows generate drafts.',
  },
  {
    key: 'collab',
    field: 'hermesCollab',
    label: 'Propose creator collab deals for Telegram approval',
    note: 'Off by default (unticked). On: once a creator gives handle + Insights, Hermes prepares a proposal within your ceilings for your Approve tap on Telegram (never reveals terms or creates codes alone).',
  },
  {
    key: 'collabOffer',
    field: 'hermesCollabOffer',
    label: 'Let Hermes make the hosting offer and handle counters',
    note: 'Off by default (unticked); needs the switch above on. On: after handle + Insights, Hermes offers a complimentary weeknight stay within your ceilings for the listed deliverables, explains the hosting-only budget if asked for a fee, steers away from peak dates, and concedes at most one night when the numbers earn it. Only an accepted deal reaches your Approve card; the booking code still waits for your tap.',
  },
  {
    key: 'takeover',
    field: 'waTakeoverHold',
    label: 'Hold scheduled messages while you have a guest\'s chat',
    note: 'Off by default (unticked). On: while you are writing to a guest on WhatsApp, their scheduled messages (ID reminder, check-in reminder, welcome) wait, but only until 1 hour after your last message, then go out by themselves. Send now on a message overrides the hold. The chat also goes back to Hermes when the guest writes 24 hours or more after your last message, so a chat you forget to resume never stays silent.',
  },
  {
    key: 'nemotron',
    field: 'hermesNemotron',
    label: 'Nemotron for enquiry small talk',
    note: 'On: plain greetings and small talk at the enquiry stage are answered by NVIDIA Nemotron (names, numbers and IDs removed). Prices, bookings, payments, IDs, policies and every guest who has a quote or booking always go to Claude. Off: Claude answers everything.',
  },
];

const INSTAGRAM_SWITCHES: Array<{
  key: 'instagram' | 'hermesInstagram' | 'hermesInstagramClaudeFailover' | 'hermesInstagramShared' | 'hermesCaseFile' | 'hermesGuestThreads' | 'hermesGeminiFirst';
  field: 'instagram' | 'hermesInstagram' | 'hermesInstagramClaudeFailover' | 'hermesInstagramShared' | 'hermesCaseFile' | 'hermesGuestThreads' | 'hermesGeminiFirst';
  label: string;
  note: string;
  showNvidiaKey?: boolean;
}> = [
  { key: 'instagram', field: 'instagram', label: 'Instagram message alerts', note: 'Sends a push when a new Instagram DM arrives. Never includes the message text.' },
  {
    key: 'hermesInstagram',
    field: 'hermesInstagram',
    label: 'Hermes answers Instagram messages',
    note: 'Hermes replies to new DMs (text, story replies, and attachments) on NVIDIA Nemotron by default, quotes stays, and creates Book & Pay holds/links like WhatsApp while alerts above are on and you have not taken over.',
  },
  {
    key: 'hermesInstagramClaudeFailover',
    field: 'hermesInstagramClaudeFailover',
    label: 'Fail over Instagram replies to Claude API',
    note: 'Off (default): Instagram runs strictly on NVIDIA Nemotron — zero Claude calls; if Nemotron is unavailable, hands to you on Telegram. On: uses Claude API only when Nemotron fails.',
    showNvidiaKey: true,
  },
  {
    key: 'hermesInstagramShared',
    field: 'hermesInstagramShared',
    label: 'Instagram on the WhatsApp engine',
    note: 'On: Instagram DMs are answered like WhatsApp, with the same house rules, rates, deposit and ID steps. NVIDIA only answers small talk when the Nemotron switch is on, and Claude answers prices, dates and bookings and backs NVIDIA up. Off (default): the older Instagram setup above.',
  },
  {
    key: 'hermesCaseFile',
    field: 'hermesCaseFile',
    label: 'Guest case files for Hermes',
    note: 'On: before every WhatsApp and Instagram reply, Hermes reads the guest\'s case file: their stay or enquiry, deposit, who wrote last, what is still unanswered, and the recent chat including your own replies. Off (default): Hermes sees only its own chat history.',
  },
  {
    key: 'hermesGuestThreads',
    field: 'hermesGuestThreads',
    label: 'One thread per guest request',
    note: 'On (needs guest case files on): each thing a guest asks for, like a booking, early check-in or a refund, gets its own line in their case file with its status, and Hermes updates it after every reply. A guest who writes on both WhatsApp and Instagram shares one case file once they give their mobile number on Instagram. Off (default): no request threads.',
  },
  {
    key: 'hermesGeminiFirst',
    field: 'hermesGeminiFirst',
    label: 'Gemini first, Claude as backup',
    note: 'On: every WhatsApp and Instagram reply that Claude would write (prices, dates, bookings, payments, IDs, complaints) goes to Gemini first, with the same house rules, rate and booking tools, knowledge and case file. If Gemini fails, Claude answers that reply, and Gemini is skipped for 30 minutes before it is tried again. Small talk still starts on NVIDIA. Needs GEMINI_API_KEY on Hermes. Off (default): Claude answers those replies.',
  },
];

export function AdminHermesPowers() {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: SETTINGS_KEY, queryFn: () => adminFetch<SettingsView>('/api/admin/settings') });
  const [password, setPassword] = useState('');
  const [ceilingsDraft, setCeilingsDraft] = useState<CollabCeilings | null>(null);
  /** Pending toggle changes collected before a single save transaction. */
  const [pendingChanges, setPendingChanges] = useState<Record<string, boolean | CollabCeilings>>({});

  const serverCeilings = settings.data?.hermes.collabCeilings.value;
  useEffect(() => {
    if (serverCeilings && !ceilingsDraft) setCeilingsDraft(serverCeilings);
  }, [serverCeilings]);

  const save = useMutation({
    mutationFn: (patch: Record<string, unknown>) =>
      adminFetch('/api/admin/settings', { method: 'PATCH', body: JSON.stringify({ ...patch, confirmPassword: password }) }),
    onSuccess: () => {
      setPassword('');
      setCeilingsDraft(null);
      setPendingChanges({});
      void queryClient.invalidateQueries({ queryKey: SETTINGS_KEY });
    },
  });

  const hermes = settings.data?.hermes;
  const instagram = settings.data?.instagram;
  const hermesInstagram = settings.data?.hermesInstagram;
  const hermesInstagramClaudeFailover = settings.data?.hermesInstagramClaudeFailover;
  const hermesInstagramShared = settings.data?.hermesInstagramShared;
  const hermesCaseFile = settings.data?.hermesCaseFile;
  const hermesGuestThreads = settings.data?.hermesGuestThreads;
  const hermesGeminiFirst = settings.data?.hermesGeminiFirst;
  if (!hermes || instagram === undefined || hermesInstagram === undefined || hermesInstagramClaudeFailover === undefined || hermesInstagramShared === undefined || hermesCaseFile === undefined || hermesGuestThreads === undefined || hermesGeminiFirst === undefined) return null;

  const igValues = { instagram, hermesInstagram, hermesInstagramClaudeFailover, hermesInstagramShared, hermesCaseFile, hermesGuestThreads, hermesGeminiFirst };
  const inputCls = 'mt-1 w-24 rounded-lg border border-border bg-card px-2 py-1.5 text-[12px] text-primary';

  const hasPendingChanges = Object.keys(pendingChanges).length > 0;

  const toggleField = (field: string, nextValue: boolean) => {
    setPendingChanges((prev) => ({ ...prev, [field]: nextValue }));
  };

  const savePending = () => {
    if (!hasPendingChanges || !password) return;
    save.mutate({ ...pendingChanges });
  };

  return (
    <div className="w-full rounded-xl border border-border bg-background p-3" data-testid="card-hermes-settings">
      <p className="text-sm font-bold text-primary">Hermes &amp; Instagram settings</p>
      <p className="mt-1 text-[11px] text-muted-foreground">Enter your admin password once, toggle any switches below, then click Save changes.</p>
      <input
        type="password"
        aria-label="Admin password"
        placeholder="Admin password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        className="mt-2 w-44 rounded-lg border border-border bg-card px-3 py-2 text-[13px] text-primary"
        data-testid="input-hermes-settings-password"
      />

      <div className="mt-4 space-y-3">
        <p className="text-xs font-bold uppercase tracking-[.08em] text-muted-foreground">Hermes on WhatsApp &amp; Collabs</p>
        {HERMES_POWERS.map(({ key, field, label, note }) => {
          const on = hermes[key].value;
          const pending = pendingChanges[field];
          const effective = pending !== undefined ? pending : on;
          return (
            <div key={key} className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <div className="max-w-2xl">
                <p className="text-[13px] font-bold text-primary">{label}: {effective ? 'on' : 'off'}{pending !== undefined ? ' (pending)' : ''}</p>
                <p className="text-[11px] text-muted-foreground">{note}</p>
                {key === 'nemotron' && (
                  <p className="text-[11px] text-muted-foreground" data-testid="text-hermes-nvidia-key">
                    NVIDIA key on the hermes service: {NVIDIA_KEY[hermes.nvidiaKey]}
                  </p>
                )}
              </div>
              <button
                type="button"
                disabled={save.isPending}
                onClick={() => toggleField(field, !on)}
                className="rounded-full border border-border px-4 py-2 text-[11px] font-bold uppercase tracking-[.08em] text-primary disabled:opacity-50"
                data-testid={`button-hermes-${key}-toggle`}
              >
                {effective ? 'Switch off' : 'Switch on'}
              </button>
            </div>
          );
        })}

        {ceilingsDraft && (
          <details className="rounded-lg border border-border/80 bg-card/50 p-3">
            <summary className="cursor-pointer text-[12px] font-bold text-primary">Creator collaboration ceilings (server-only limits)</summary>
            <div className="mt-3 flex flex-wrap items-end gap-3 text-[11px] text-muted-foreground">
              <label>Max % off<input type="number" min={0} max={100} value={ceilingsDraft.maxPercent} onChange={(e) => setCeilingsDraft({ ...ceilingsDraft, maxPercent: Number(e.target.value) })} className={inputCls} /></label>
              <label>Max free nights<input type="number" min={0} max={7} value={ceilingsDraft.maxFreeNights} onChange={(e) => setCeilingsDraft({ ...ceilingsDraft, maxFreeNights: Number(e.target.value) })} className={inputCls} /></label>
              <label>Min nightly ₹<input type="number" min={0} max={25000} value={ceilingsDraft.minNightlyInr} onChange={(e) => setCeilingsDraft({ ...ceilingsDraft, minNightlyInr: Number(e.target.value) })} className={inputCls} /></label>
              <label>Min nights<input type="number" min={1} max={14} value={ceilingsDraft.minNights} onChange={(e) => setCeilingsDraft({ ...ceilingsDraft, minNights: Number(e.target.value) })} className={inputCls} /></label>
              <label>Max guests<input type="number" min={1} max={5} value={ceilingsDraft.maxGuests} onChange={(e) => setCeilingsDraft({ ...ceilingsDraft, maxGuests: Number(e.target.value) })} className={inputCls} /></label>
              <label>Code expiry (days)<input type="number" min={1} max={180} value={ceilingsDraft.expiresDays} onChange={(e) => setCeilingsDraft({ ...ceilingsDraft, expiresDays: Number(e.target.value) })} className={inputCls} /></label>
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={ceilingsDraft.weekdaysOnly} onChange={(e) => setCeilingsDraft({ ...ceilingsDraft, weekdaysOnly: e.target.checked })} />Sun–Thu only</label>
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={ceilingsDraft.allowPeak} onChange={(e) => setCeilingsDraft({ ...ceilingsDraft, allowPeak: e.target.checked })} />Allow peak dates</label>
              <button
                type="button"
                disabled={save.isPending}
                onClick={() => setPendingChanges((prev) => ({ ...prev, collabCeilings: ceilingsDraft }))}
                className="rounded-full bg-primary px-3 py-1.5 text-[11px] font-bold text-primary-foreground disabled:opacity-50"
              >
                Queue ceilings
              </button>
            </div>
          </details>
        )}
      </div>

      <div className="mt-4 space-y-3 border-t border-border pt-3">
        <p className="text-xs font-bold uppercase tracking-[.08em] text-muted-foreground">Instagram</p>
        {INSTAGRAM_SWITCHES.map(({ key, field, label, note, showNvidiaKey }) => {
          const on = igValues[key].value;
          const pending = pendingChanges[field];
          const effective = pending !== undefined ? pending : on;
          return (
            <div key={key} className="mt-2 flex flex-wrap items-center justify-between gap-2" data-testid={`card-${field}`}>
              <div className="max-w-2xl">
                <p className="text-[13px] font-bold text-primary">{label}: {effective ? 'on' : 'off'}{pending !== undefined ? ' (pending)' : ''}</p>
                <p className="text-[11px] text-muted-foreground">{note}</p>
                {showNvidiaKey && (
                  <p className="text-[11px] text-muted-foreground" data-testid="text-ig-nvidia-key">
                    NVIDIA key on the hermes service: {NVIDIA_KEY[hermes.nvidiaKey]}
                  </p>
                )}
              </div>
              <button
                type="button"
                disabled={save.isPending}
                onClick={() => toggleField(field, !on)}
                className="rounded-full border border-border px-4 py-2 text-[11px] font-bold uppercase tracking-[.08em] text-primary disabled:opacity-50"
                data-testid={`button-${field}-toggle`}
              >
                {effective ? 'Switch off' : 'Switch on'}
              </button>
            </div>
          );
        })}
      </div>

      {hasPendingChanges && (
        <div className="mt-3 flex items-center gap-2">
          <button
            type="button"
            disabled={!password || save.isPending}
            onClick={savePending}
            className="rounded-full bg-primary px-4 py-2 text-[11px] font-bold text-primary-foreground disabled:opacity-50"
            data-testid="button-hermes-settings-save"
          >
            {save.isPending ? 'Saving…' : 'Save changes'}
          </button>
          <button
            type="button"
            onClick={() => { setPendingChanges({}); setPassword(''); }}
            className="rounded-full border border-border px-4 py-2 text-[11px] font-bold text-primary disabled:opacity-50"
          >
            Cancel
          </button>
        </div>
      )}
      {save.isError && <p className="mt-2 text-[12px] text-[#A65E45]" role="alert">{(save.error as Error).message}</p>}
    </div>
  );
}
