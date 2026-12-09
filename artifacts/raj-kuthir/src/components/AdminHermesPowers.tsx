import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminFetch } from '@/lib/admin-api';
import type { SettingsView } from '@workspace/admin-client';

/** What Hermes may do on its own on WhatsApp. Switching one off takes effect at once; changing it asks for the admin password. */
const SETTINGS_KEY = ['/api/admin/settings'];
const POWERS = [
  { key: 'hold', field: 'hermesHold', label: 'Hold dates and send a payment link', note: 'Off: Hermes quotes, then hands the guest to you to book.' },
  { key: 'offers', field: 'hermesOffers', label: 'Offer the direct-booking discount (up to 10%, off-peak)', note: 'Off: Hermes quotes the list price only.' },
  { key: 'nemotron', field: 'hermesNemotron', label: 'Nemotron for enquiry small talk', note: 'On: plain greetings and small talk at the enquiry stage are answered by NVIDIA Nemotron (names, numbers and IDs removed). Prices, bookings, payments, IDs, policies and every guest who has a quote or booking always go to Claude. Off: Claude answers everything.' },
  { key: 'autoConvert', field: 'hermesAutoConvert', label: 'Auto-reply old inbox chats and try to convert', note: 'Off by default (unticked). On: collabs get thanks + a request for handle and Insights only (never terms); leads get a quote offer. WhatsApp chats are handed to you to reply from the inbox; Instagram chats are auto-replied.' },
] as const;
const NVIDIA_KEY = {
  set: 'set',
  missing: 'NOT set (add NVIDIA_API_KEY in Railway)',
  unknown: 'not reported yet (shows after the next guest message)',
} as const;

export function AdminHermesPowers() {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: SETTINGS_KEY, queryFn: () => adminFetch<SettingsView>('/api/admin/settings') });
  const [password, setPassword] = useState('');

  const save = useMutation({
    mutationFn: (patch: Record<string, boolean>) =>
      adminFetch('/api/admin/settings', { method: 'PATCH', body: JSON.stringify({ ...patch, confirmPassword: password }) }),
    onSuccess: () => {
      setPassword('');
      void queryClient.invalidateQueries({ queryKey: SETTINGS_KEY });
    },
  });

  const hermes = settings.data?.hermes;
  if (!hermes) return null;

  return (
    <div className="w-full rounded-xl border border-border bg-background p-3" data-testid="card-hermes-powers">
      <p className="text-sm font-bold text-primary">What Hermes may do on its own</p>
      <input
        type="password"
        aria-label="Admin password"
        placeholder="Admin password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        className="mt-2 w-44 rounded-lg border border-border bg-card px-3 py-2 text-[13px] text-primary"
        data-testid="input-hermes-powers-password"
      />
      {POWERS.map(({ key, field, label, note }) => {
        const on = hermes[key].value;
        return (
          <div key={key} className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-[13px] font-bold text-primary">{label}: {on ? 'on' : 'off'}</p>
              <p className="text-[11px] text-muted-foreground">{note}</p>
              {key === 'nemotron' && (
                <p className="text-[11px] text-muted-foreground" data-testid="text-hermes-nvidia-key">
                  NVIDIA key on the hermes service: {NVIDIA_KEY[hermes.nvidiaKey]}
                </p>
              )}
            </div>
            <button
              type="button"
              disabled={!password || save.isPending}
              onClick={() => save.mutate({ [field]: !on })}
              className="rounded-full border border-border px-4 py-2 text-[11px] font-bold uppercase tracking-[.08em] text-primary disabled:opacity-50"
              data-testid={`button-hermes-${key}-toggle`}
            >
              {on ? 'Switch off' : 'Switch on'}
            </button>
          </div>
        );
      })}
      {save.isError && <p className="mt-2 text-[12px] text-[#A65E45]" role="alert">{(save.error as Error).message}</p>}
    </div>
  );
}
