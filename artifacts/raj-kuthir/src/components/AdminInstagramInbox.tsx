import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { getIgConversations, getIgMessages, type IgConversation } from '@workspace/admin-client';

/**
 * Read-only Instagram DMs. Nothing is sent from here and nothing refreshes on
 * a timer; the Refresh button is the only reload.
 */
const CONVERSATIONS_KEY = ['ig-inbox-conversations'];

function time(value: string | null): string {
  if (!value) return '—';
  return new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }).format(new Date(value));
}

/** Name or username when Instagram gave one; otherwise the last four digits of the account id. */
function nameOf(row: IgConversation): string {
  if (row.displayName) return row.displayName;
  if (row.username) return '@' + row.username;
  return 'Account ending ' + row.igsid.slice(-4);
}

export function AdminInstagramInbox({ enabled }: { enabled: boolean }) {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const conversations = useQuery({ queryKey: CONVERSATIONS_KEY, queryFn: () => getIgConversations(), enabled, retry: false });
  const messages = useQuery({
    queryKey: ['ig-inbox-messages', selected],
    queryFn: () => getIgMessages(selected!),
    enabled: enabled && Boolean(selected),
    retry: false,
  });
  const rows = conversations.data?.conversations ?? [];
  const current = rows.find((row) => row.igsid === selected) ?? null;
  const busy = conversations.isFetching || messages.isFetching;

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    if (selected) void queryClient.invalidateQueries({ queryKey: ['ig-inbox-messages', selected] });
  };

  return (
    <section aria-label="Instagram inbox">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="font-serif text-2xl text-primary">Instagram DMs</h2>
          <p className="mt-1 text-[13px] text-muted-foreground">Read-only. Replies are not sent from the console; the 24-hour window shows whether Instagram still allows one.</p>
        </div>
        <button type="button" onClick={refresh} disabled={busy} className="inline-flex items-center gap-2 rounded-full border border-border px-3 py-2 text-xs font-bold text-primary disabled:opacity-50">
          <RefreshCw size={14} className={busy ? 'animate-spin' : ''} aria-hidden />
          Refresh
        </button>
      </div>

      <div className="mt-4 grid min-h-[360px] overflow-hidden rounded-2xl border border-border bg-card md:grid-cols-[minmax(230px,0.8fr)_minmax(0,1.7fr)]">
        <div className="min-w-0 border-b border-border md:border-b-0 md:border-r">
          <p className="border-b border-border px-4 py-3 text-xs font-bold uppercase tracking-[.08em] text-muted-foreground">Conversations · {rows.length}</p>
          {conversations.isLoading && <p className="p-4 text-sm text-muted-foreground">Loading conversations…</p>}
          {conversations.isError && <p className="p-4 text-sm text-destructive" role="alert">Could not load Instagram conversations. Refresh to try again.</p>}
          {!conversations.isLoading && !conversations.isError && !rows.length && <p className="p-4 text-sm text-muted-foreground">No Instagram conversations yet.</p>}
          <ul className="max-h-[420px] divide-y divide-border overflow-y-auto">
            {rows.map((row) => (
              <li key={row.igsid}>
                <button
                  type="button"
                  onClick={() => setSelected(row.igsid)}
                  aria-current={selected === row.igsid ? 'true' : undefined}
                  className={'w-full px-4 py-3 text-left transition-colors hover:bg-secondary/70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ' + (selected === row.igsid ? 'bg-secondary' : '')}
                >
                  <span className="block truncate text-sm font-semibold text-primary">{nameOf(row)}</span>
                  <span className="mt-1 block text-[11px] text-muted-foreground">Last message {time(row.lastMessageAt)}</span>
                  <span className={'mt-2 inline-block rounded-full px-2 py-1 text-[10px] font-bold ' + (row.replyWindowOpen ? 'bg-primary/10 text-primary' : 'bg-background text-muted-foreground')}>
                    {row.replyWindowOpen ? 'Reply window open' : 'Reply window closed'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>

        <div className="min-w-0 p-4">
          {!selected && <p className="grid h-full place-items-center text-center text-sm text-muted-foreground">Choose a conversation to read its messages.</p>}
          {selected && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                <p className="font-semibold text-primary">{current ? nameOf(current) : 'Account ending ' + selected.slice(-4)}</p>
                {current && (
                  <span className={'rounded-full px-2 py-1 text-[11px] font-bold ' + (current.replyWindowOpen ? 'bg-primary/10 text-primary' : 'bg-background text-muted-foreground')}>
                    {current.replyWindowOpen ? 'Reply window open' : 'Reply window closed'}
                  </span>
                )}
              </div>
              {messages.isLoading && <p className="pt-4 text-sm text-muted-foreground">Loading messages…</p>}
              {messages.isError && <p className="pt-4 text-sm text-destructive" role="alert">Could not load this conversation.</p>}
              {messages.data && !messages.data.messages.length && <p className="pt-4 text-sm text-muted-foreground">No messages stored.</p>}
              <ul className="mt-3 max-h-[380px] space-y-3 overflow-y-auto" aria-label="Messages">
                {messages.data?.messages.map((m, i) => (
                  <li key={i} className={'flex ' + (m.direction === 'echo' ? 'justify-end' : 'justify-start')}>
                    <div className={'max-w-[88%] rounded-2xl px-3 py-2 ' + (m.direction === 'echo' ? 'bg-primary text-primary-foreground' : 'border border-border bg-background text-foreground')}>
                      <p className="text-[10px] font-bold uppercase tracking-wide opacity-70">{m.direction === 'echo' ? 'Sent by you' : 'Guest'}</p>
                      <p className="whitespace-pre-wrap break-words text-sm">{m.bodyText ?? `[${m.msgType} message]`}</p>
                      <p className="mt-1 text-[10px] opacity-70">{time(m.createdAt)}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
