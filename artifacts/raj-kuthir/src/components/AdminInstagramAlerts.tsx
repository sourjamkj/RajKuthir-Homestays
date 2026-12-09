import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminFetch } from '@/lib/admin-api';
import type { SettingsView } from '@workspace/admin-client';

/**
 * Instagram switches, all off by default: owner push for a new DM (never includes the text),
 * "Hermes answers Instagram DMs" (Nemotron-only by default, needs alerts on), and optional
 * failover to Claude API when Nemotron fails. Changing any switch asks for the admin password.
 */
const SETTINGS_KEY = ['/api/admin/settings'];
const NVIDIA_KEY = {
  set: 'set',
  missing: 'NOT set (add NVIDIA_API_KEY in Railway)',
  unknown: 'not reported yet (shows after next Nemotron reply)',
} as const;

export function AdminInstagramAlerts() {
  return (
    <>
      <Toggle field="instagram" title="Instagram message alerts" note="Sends a push when a new Instagram DM arrives. Never includes the message text." />
      <Toggle
        field="hermesInstagram"
        title="Hermes answers Instagram messages"
        note="Hermes replies to new DMs (text, story replies, and attachments) on NVIDIA Nemotron by default, quotes stays, and creates Book & Pay holds/links like WhatsApp while alerts above are on and you have not taken over the thread."
      />
      <Toggle
        field="hermesInstagramClaudeFailover"
        title="Fail over Instagram replies to Claude API"
        note="Off (default): Instagram runs strictly on NVIDIA Nemotron — zero Claude calls; if Nemotron is unavailable, the chat is handed to you on Telegram. On: uses Claude API only when Nemotron fails."
        showNvidiaKey
      />
    </>
  );
}

function Toggle({
  field,
  title,
  note,
  showNvidiaKey,
}: {
  field: 'instagram' | 'hermesInstagram' | 'hermesInstagramClaudeFailover';
  title: string;
  note: string;
  showNvidiaKey?: boolean;
}) {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: SETTINGS_KEY, queryFn: () => adminFetch<SettingsView>('/api/admin/settings') });
  const [password, setPassword] = useState('');

  const save = useMutation({
    mutationFn: (value: boolean) =>
      adminFetch('/api/admin/settings', { method: 'PATCH', body: JSON.stringify({ [field]: value, confirmPassword: password }) }),
    onSuccess: () => {
      setPassword('');
      void queryClient.invalidateQueries({ queryKey: SETTINGS_KEY });
    },
  });

  const on = settings.data?.[field].value;
  if (on === undefined) return null;

  return (
    <div className="w-full rounded-xl border border-border bg-background p-3" data-testid={`card-${field}`}>
      <p className="text-sm font-bold text-primary">{title}: {on ? 'on' : 'off'}</p>
      <p className="mt-1 text-[11px] text-muted-foreground">{note}</p>
      {showNvidiaKey && settings.data?.hermes && (
        <p className="mt-1 text-[11px] text-muted-foreground" data-testid="text-ig-nvidia-key">
          NVIDIA key on the hermes service: {NVIDIA_KEY[settings.data.hermes.nvidiaKey]}
        </p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          type="password"
          aria-label="Admin password"
          placeholder="Admin password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-44 rounded-lg border border-border bg-card px-3 py-2 text-[13px] text-primary"
          data-testid={`input-${field}-password`}
        />
        <button
          type="button"
          disabled={!password || save.isPending}
          onClick={() => save.mutate(!on)}
          className="rounded-full border border-border px-4 py-2 text-[11px] font-bold uppercase tracking-[.08em] text-primary disabled:opacity-50"
          data-testid={`button-${field}-toggle`}
        >
          {on ? 'Switch off' : 'Switch on'}
        </button>
        {save.isError && <span className="text-[12px] text-[#A65E45]" role="alert">{(save.error as Error).message}</span>}
      </div>
    </div>
  );
}
