import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { getIgConversations, getIgMessages, sendIgReply, setIgConversationState, syncInboxes, type ConversationCategory, type IgConversation } from '@workspace/admin-client';

/**
 * Instagram DMs. Replies are sent only when the owner presses Send; nothing
 * refreshes on a timer, and the Refresh button is the only reload.
 */
const CONVERSATIONS_KEY = ['ig-inbox-conversations'];
const REPLY_LIMIT_BYTES = 1000;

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

/** Owner reply under the open thread. Keyed by igsid at the call site, so a draft never follows the wrong guest. */
function ReplyBox({ igsid, windowOpen, suggestedDraft }: { igsid: string; windowOpen: boolean; suggestedDraft?: string | null }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState('');
  const bytes = new TextEncoder().encode(draft).length;
  const over = bytes > REPLY_LIMIT_BYTES;
  const send = useMutation({
    mutationFn: () => sendIgReply(igsid, draft),
    onSuccess: () => {
      setDraft('');
      void queryClient.invalidateQueries({ queryKey: ['ig-inbox-messages', igsid] });
      void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    },
  });

  return (
    <div className="mt-4 grid gap-3 border-t border-border pt-4">
      {suggestedDraft && (
        <div className="rounded-xl border border-border bg-secondary/50 p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold uppercase tracking-wide text-primary">Suggested reply draft</span>
            {windowOpen && (
              <button type="button" onClick={() => setDraft(suggestedDraft)} className="rounded-full border border-border bg-card px-2.5 py-1 text-[10px] font-bold text-primary">
                Use draft
              </button>
            )}
          </div>
          <p className="mt-1 select-all whitespace-pre-wrap text-muted-foreground">{suggestedDraft}</p>
        </div>
      )}
    <form
      className="grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (windowOpen && draft.trim() && !over) send.mutate();
      }}
    >
      <label htmlFor="ig-reply" className="text-xs font-bold text-primary">Reply to this guest</label>
      <textarea
        id="ig-reply"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        disabled={!windowOpen || send.isPending}
        rows={3}
        aria-describedby="ig-reply-help"
        aria-invalid={over || undefined}
        className="w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-sm disabled:opacity-50"
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p id="ig-reply-help" className={'text-[11px] ' + (over ? 'font-bold text-destructive' : 'text-muted-foreground')}>
          {windowOpen
            ? `${bytes} of ${REPLY_LIMIT_BYTES} bytes${over ? ' — too long, shorten the reply' : ''}`
            : 'The guest must message again before you can reply.'}
        </p>
        <button
          type="submit"
          disabled={!windowOpen || send.isPending || !draft.trim() || over}
          className="rounded-full bg-primary px-4 py-2 text-xs font-bold text-primary-foreground disabled:opacity-50"
        >
          {send.isPending ? 'Sending…' : 'Send'}
        </button>
      </div>
      {send.isError && <p className="text-sm text-destructive" role="alert">{send.error.message}</p>}
      {send.isSuccess && send.data.warning && <p className="text-sm text-muted-foreground" role="status">{send.data.warning}</p>}
    </form>
    </div>
  );
}

const CAT_BADGE: Record<ConversationCategory, string> = {
  collab: 'bg-purple-500/15 text-purple-800',
  lead: 'bg-sky-500/15 text-sky-800',
  converted: 'bg-emerald-500/15 text-emerald-700',
  other: 'bg-background text-muted-foreground',
};

/** The Instagram inbox. With `igsid` it shows that one conversation only (the Front desk's record). */
export function AdminInstagramInbox({ enabled, igsid }: { enabled: boolean; igsid?: string }) {
  const queryClient = useQueryClient();
  const [picked, setSelected] = useState<string | null>(null);
  const selected = igsid ?? picked;
  const [filter, setFilter] = useState<'all' | 'lead' | 'collab'>('all');
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const conversations = useQuery({ queryKey: CONVERSATIONS_KEY, queryFn: () => getIgConversations(), enabled, retry: false });
  const messages = useQuery({
    queryKey: ['ig-inbox-messages', selected],
    queryFn: () => getIgMessages(selected!),
    enabled: enabled && Boolean(selected),
    retry: false,
  });
  const allRows = conversations.data?.conversations ?? [];
  const rows = allRows.filter((r) => filter === 'all' || r.category === filter);
  const current = allRows.find((row) => row.igsid === selected) ?? null;
  const sync = useMutation({
    mutationFn: () => syncInboxes(),
    onSuccess: (res) => {
      setSyncMsg(`Scanned ${res.counts.total}: ${res.counts.lead} leads, ${res.counts.collab} collabs${res.igBackfill.syncedMessages ? ` (${res.igBackfill.syncedMessages} historical IG messages imported)` : ''}.`);
      void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    },
    onError: (err) => setSyncMsg(err instanceof Error ? err.message : 'Sync failed.'),
  });
  const busy = conversations.isFetching || messages.isFetching || sync.isPending;
  const toggleState = useMutation({
    mutationFn: (next: { igsid: string; state: 'bot' | 'human' }) => setIgConversationState(next.igsid, next.state),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    },
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    if (selected) void queryClient.invalidateQueries({ queryKey: ['ig-inbox-messages', selected] });
  };

  const messagePane = (
        <div className="min-w-0 p-4">
          {!selected && <p className="grid h-full place-items-center text-center text-sm text-muted-foreground">Choose a conversation to read its messages.</p>}
          {selected && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                <p className="font-semibold text-primary">{current ? nameOf(current) : 'Account ending ' + selected.slice(-4)}</p>
                {current && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={'rounded-full px-2 py-1 text-[11px] font-bold ' + (current.replyWindowOpen ? 'bg-primary/10 text-primary' : 'bg-background text-muted-foreground')}>
                      {current.replyWindowOpen ? 'Reply window open' : 'Reply window closed'}
                    </span>
                    <button
                      type="button"
                      disabled={toggleState.isPending}
                      onClick={() => toggleState.mutate({ igsid: current.igsid, state: current.state === 'bot' ? 'human' : 'bot' })}
                      className="rounded-full border border-border px-3 py-1 text-[11px] font-bold text-primary disabled:opacity-50"
                      data-testid="button-ig-toggle-state"
                    >
                      {current.state === 'bot' ? 'Pause bot' : 'Resume bot'}
                    </button>
                  </div>
                )}
              </div>
              {messages.isLoading && <p className="pt-4 text-sm text-muted-foreground">Loading messages…</p>}
              {messages.isError && <p className="pt-4 text-sm text-destructive" role="alert">Could not load this conversation.</p>}
              {messages.data && !messages.data.messages.length && <p className="pt-4 text-sm text-muted-foreground">No messages stored.</p>}
              <ul className="mt-3 max-h-[380px] space-y-3 overflow-y-auto" aria-label="Messages">
                {messages.data?.messages.map((m, i) => {
                  const attachments = m.media ?? [];
                  const isMedia = attachments.length > 0 || m.msgType === 'attachment' || m.msgType === 'story_reply';
                  return (
                    <li key={i} className={'flex ' + (m.direction === 'echo' ? 'justify-end' : 'justify-start')}>
                      <div className={'max-w-[88%] rounded-2xl px-3 py-2 ' + (m.direction === 'echo' ? 'bg-primary text-primary-foreground' : 'border border-border bg-background text-foreground')}>
                        <div className="flex items-center gap-2">
                          <p className="text-[10px] font-bold uppercase tracking-wide opacity-70">{m.direction === 'echo' ? 'Sent by you' : 'Guest'}</p>
                          {isMedia && (
                            <span className="rounded bg-black/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide opacity-80">
                              {m.msgType === 'story_reply' ? 'Story reply' : 'Attachment'}
                            </span>
                          )}
                        </div>
                        {(m.bodyText || attachments.length === 0) && (
                          <p className="whitespace-pre-wrap break-words text-sm">{m.bodyText ?? `[${m.msgType} message]`}</p>
                        )}
                        {attachments.length > 0 && (
                          <div className="mt-1.5 space-y-1.5">
                            {attachments.map((att, j) => {
                              const isImage =
                                !!att.url &&
                                (att.type === 'image' ||
                                  att.mimeType?.startsWith('image/') ||
                                  /\.(jpe?g|png|webp|gif)(\?|$)/i.test(att.url));
                              const label = att.type === 'ig_reel' ? 'Reel' : att.type === 'story_reply' ? 'Story' : att.type;
                              if (isImage && att.url) {
                                return (
                                  <a key={j} href={att.url} target="_blank" rel="noreferrer" className="block">
                                    <img
                                      src={att.url}
                                      alt={att.title ?? label}
                                      loading="lazy"
                                      className="max-h-56 max-w-full rounded-lg border border-border/50 object-contain"
                                    />
                                    <span className="mt-1 inline-block text-[11px] underline underline-offset-2 opacity-80">
                                      {att.title ? `${att.title} · ` : ''}Open image ↗
                                    </span>
                                  </a>
                                );
                              }
                              if (att.url) {
                                return (
                                  <a
                                    key={j}
                                    href={att.url}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-background/60 px-2.5 py-1 text-xs font-medium underline-offset-2 hover:underline"
                                  >
                                    <span>{label}{att.title ? `: ${att.title}` : ''}</span>
                                    <span aria-hidden="true">↗</span>
                                  </a>
                                );
                              }
                              return (
                                <span
                                  key={j}
                                  className="inline-block rounded-lg border border-border/60 bg-background/40 px-2 py-0.5 text-xs opacity-85"
                                >
                                  [{label}]{att.title ? `: ${att.title}` : ''}
                                </span>
                              );
                            })}
                          </div>
                        )}
                        <p className="mt-1 text-[10px] opacity-70">{time(m.createdAt)}</p>
                      </div>
                    </li>
                  );
                })}
              </ul>
              {current && <ReplyBox key={selected} igsid={selected} windowOpen={current.replyWindowOpen} suggestedDraft={current.draftReply} />}
            </>
          )}
        </div>
  );

  if (igsid !== undefined) return <section aria-label="Instagram">{messagePane}</section>;

  return (
    <section aria-label="Instagram inbox">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="font-serif text-2xl text-primary">Instagram DMs</h2>
          <p className="mt-1 text-[13px] text-muted-foreground">Press Send to reply manually (a manual reply pauses Hermes on that thread for 1 hour, or until you click Resume bot; Hermes then answers any message left waiting). Works inside the 24-hour window after the guest's last message.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => sync.mutate()} disabled={busy} className="inline-flex items-center gap-2 rounded-full border border-border px-3 py-2 text-xs font-bold text-primary disabled:opacity-50" data-testid="button-ig-sync-categorize">
            Sync &amp; categorize
          </button>
          <button type="button" onClick={refresh} disabled={busy} className="inline-flex items-center gap-2 rounded-full border border-border px-3 py-2 text-xs font-bold text-primary disabled:opacity-50">
            <RefreshCw size={14} className={busy ? 'animate-spin' : ''} aria-hidden />
            Refresh
          </button>
        </div>
      </div>

      {syncMsg && <p className="mt-2 rounded-xl bg-secondary p-2.5 text-xs text-primary" role="status">{syncMsg}</p>}

      <div className="mt-4 grid min-h-[360px] overflow-hidden rounded-2xl border border-border bg-card md:grid-cols-[minmax(230px,0.8fr)_minmax(0,1.7fr)]">
        <div className="min-w-0 border-b border-border md:border-b-0 md:border-r">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
            <p className="text-xs font-bold uppercase tracking-[.08em] text-muted-foreground">Conversations · {rows.length}</p>
            <div className="flex gap-1">
              {(['all', 'lead', 'collab'] as const).map((tab) => (
                <button key={tab} type="button" onClick={() => setFilter(tab)} className={'rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ' + (filter === tab ? 'bg-primary text-primary-foreground' : 'border border-border text-muted-foreground')}>
                  {tab}
                </button>
              ))}
            </div>
          </div>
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
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <span className={'inline-block rounded-full px-2 py-1 text-[10px] font-bold ' + (row.replyWindowOpen ? 'bg-primary/10 text-primary' : 'bg-background text-muted-foreground')}>
                      {row.replyWindowOpen ? 'Reply window open' : 'Reply window closed'}
                    </span>
                    <span className={'inline-block rounded-full px-2 py-1 text-[10px] font-bold ' + (row.state === 'bot' ? 'bg-emerald-500/15 text-emerald-700' : 'bg-amber-500/15 text-amber-800')}>
                      {row.state === 'bot' ? 'Bot active' : 'Host mode'}
                    </span>
                    {row.category && (
                      <span className={'inline-block rounded-full px-2 py-1 text-[10px] font-bold uppercase ' + CAT_BADGE[row.category]}>
                        {row.category}
                      </span>
                    )}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        </div>

        {messagePane}
      </div>
    </section>
  );
}
