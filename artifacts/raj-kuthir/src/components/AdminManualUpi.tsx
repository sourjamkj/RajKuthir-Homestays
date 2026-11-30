import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminFetch } from '@/lib/admin-api';
import type { SettingsView } from '@workspace/admin-client';

/**
 * The pay page's manual UPI option (scan the QR, enter the transaction ID).
 * Off: hidden, but it comes back by itself whenever online payment is down,
 * so guests can always pay. Changing it asks for the admin password.
 */
const SETTINGS_KEY = ['/api/admin/settings'];

export function AdminManualUpi() {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: SETTINGS_KEY, queryFn: () => adminFetch<SettingsView>('/api/admin/settings') });
  const [password, setPassword] = useState('');

  const save = useMutation({
    mutationFn: (manualUpi: boolean) =>
      adminFetch('/api/admin/settings', { method: 'PATCH', body: JSON.stringify({ manualUpi, confirmPassword: password }) }),
    onSuccess: () => {
      setPassword('');
      void queryClient.invalidateQueries({ queryKey: SETTINGS_KEY });
    },
  });

  const on = settings.data?.payments.manualUpi.value;
  if (on === undefined) return null;

  return (
    <div className="w-full rounded-xl border border-border bg-background p-3" data-testid="card-manual-upi">
      <p className="text-sm font-bold text-primary">Manual UPI on the pay page: {on ? 'shown' : 'hidden (backup only)'}</p>
      <p className="mt-1 text-[11px] text-muted-foreground">
        Hidden: guests pay through the secure checkout only. If online payment stops working, the QR and transaction-ID option comes back by itself.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          type="password"
          aria-label="Admin password"
          placeholder="Admin password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-44 rounded-lg border border-border bg-card px-3 py-2 text-[13px] text-primary"
          data-testid="input-manual-upi-password"
        />
        <button
          type="button"
          disabled={!password || save.isPending}
          onClick={() => save.mutate(!on)}
          className="rounded-full border border-border px-4 py-2 text-[11px] font-bold uppercase tracking-[.08em] text-primary disabled:opacity-50"
          data-testid="button-manual-upi-toggle"
        >
          {on ? 'Hide manual UPI' : 'Show manual UPI'}
        </button>
        {save.isError && <span className="text-[12px] text-[#A65E45]" role="alert">{(save.error as Error).message}</span>}
      </div>
    </div>
  );
}
