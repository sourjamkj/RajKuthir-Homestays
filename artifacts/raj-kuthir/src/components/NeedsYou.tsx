import { useState } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { confirmDepositClaim, dismissDepositClaim, getNeedsYou, markChatIdDone, type NeedsYouItem } from '@workspace/admin-client';

export const NEEDS_YOU_KEY = ['needs-you'];

/** The banner, the guest file and the Needs you list all show the same recorded values, so they reload together. */
export const refreshGuestValues = (queryClient: QueryClient) =>
  Promise.all([NEEDS_YOU_KEY, ['admin-desk'], ['wa-crm-context']].map((queryKey) => queryClient.invalidateQueries({ queryKey })));

const TONE: Record<NeedsYouItem['kind'], string> = {
  failed_message: 'text-terracotta',
  unmatched_payment: 'text-amber',
  deposit_claim: 'text-terracotta',
  chat_id: 'text-terracotta',
  refund: 'text-amber',
  quote: 'text-amber',
  ids: 'text-foreground',
  deposit: 'text-foreground',
  balance: 'text-foreground',
};

/**
 * Everything across all guests that waits on the owner, soonest first:
 * failed messages, Razorpay payments not on a booking, deposit refunds due,
 * quote holds about to end, and arrivals in the next three days missing IDs,
 * the deposit or the balance. A row with a chat opens it.
 */
export function NeedsYou(props: { enabled: boolean; knownPhones: Set<string>; onOpen: (phone: string) => void }) {
  const needs = useQuery({
    queryKey: NEEDS_YOU_KEY,
    queryFn: getNeedsYou,
    enabled: props.enabled,
    refetchInterval: 60_000,
    retry: false,
  });
  const items = needs.data?.items ?? [];
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const settle = async (claimId: string, act: (id: string) => Promise<unknown>) => {
    setBusy(claimId);
    setProblem(null);
    try {
      await act(claimId);
      await refreshGuestValues(queryClient);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'That did not go through. Try again.');
    } finally {
      setBusy(null);
    }
  };

  if (needs.isLoading) return <div className="h-10 rounded-lg bg-muted" aria-label="Loading what needs you" />;
  if (needs.isError) return <p className="text-sm text-terracotta">Couldn't load what needs you. It will try again in a minute.</p>;

  return (
    <details open={items.length > 0} className="rounded-xl border border-border bg-card">
      <summary className="cursor-pointer px-4 py-3 text-sm font-semibold">
        {items.length ? `Needs you · ${items.length}` : 'Nothing needs you right now'}
      </summary>
      {problem && <p className="px-4 pb-2 text-sm text-terracotta">{problem}</p>}
      {items.length > 0 && (
        <ul className="max-h-72 overflow-y-auto px-4 pb-2">
          {items.map((item) => {
            const canOpen = Boolean(item.phone && props.knownPhones.has(item.phone));
            return (
              <li key={item.key} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-muted py-2 text-sm">
                <span className="min-w-0 flex-1">
                  <span className={'font-semibold ' + TONE[item.kind]}>{item.title}</span>
                  <span className="text-muted-foreground">
                    {' · '}
                    {item.name || (item.phone ? '+' + item.phone : 'No phone')}
                    {item.detail ? ` · ${item.detail}` : ''}
                  </span>
                </span>
                {item.claimId && (
                  <span className="flex gap-2">
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void settle(item.claimId!, confirmDepositClaim)}
                      className="min-h-11 rounded-lg bg-primary px-3 text-sm font-semibold text-primary-foreground disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    >
                      Confirm paid
                    </button>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void settle(item.claimId!, dismissDepositClaim)}
                      className="min-h-11 rounded-lg border border-border px-3 text-sm font-semibold disabled:opacity-50 hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    >
                      Not paid
                    </button>
                  </span>
                )}
                {item.chatIdId && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void settle(item.chatIdId!, markChatIdDone)}
                    className="min-h-11 rounded-lg border border-border px-3 text-sm font-semibold disabled:opacity-50 hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                  >
                    Done
                  </button>
                )}
                {canOpen ? (
                  <button
                    type="button"
                    onClick={() => props.onOpen(item.phone!)}
                    className="min-h-11 rounded-lg border border-border px-3 text-sm font-semibold transition-colors duration-300 hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                  >
                    Open chat
                  </button>
                ) : (
                  <span className="text-xs text-muted-foreground">No chat yet</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}
