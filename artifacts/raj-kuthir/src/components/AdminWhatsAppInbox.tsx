import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, MessageSquare, RefreshCw, Send, UserRound, Clock3 } from 'lucide-react';
import type { ConversationCategory, OutboxMessage, WhatsappMode } from '@workspace/admin-client';
import { syncInboxes } from '@workspace/admin-client';

import { adminFetch } from '@/lib/admin-api';
import { AdminWhatsAppOutbox, OUTBOX_KEY, dueSoon, idHeld } from '@/components/AdminWhatsAppOutbox';
import { AdminWhatsAppKnowledge } from '@/components/AdminWhatsAppKnowledge';

type Conversation = {
  phone: string;
  guestName?: string | null;
  state: 'bot' | 'human';
  lastInboundAt: string | null;
  lastMessageAt: string | null;
  lastMessageDirection: string | null;
  lastMessageText: string | null;
  lastMessageType: string | null;
  replyWindowOpen: boolean;
  staffRole: 'caretaker' | 'management' | null;
  assignedBookingId: string | null;
  bookingReference: string | null;
  bookingStatus: string | null;
  bookingCheckIn: string | null;
  bookingCheckOut: string | null;
  category?: ConversationCategory | null;
  draftReply?: string | null;
};

type InboxMessage = {
  waId: string;
  direction: string;
  type: string;
  text: string | null;
  status: string | null;
  statusAt: string | null;
  errorCode: string | null;
  errorTitle: string | null;
  createdAt: string;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
};

type ConversationsResponse = { conversations: Conversation[]; staff?: { role: 'caretaker' | 'management'; phone: string }[] };
const ROLE_LABEL = { caretaker: 'Caretaker', management: 'Sobuj Potro management' } as const;
type MessagesResponse = { phone: string; messages: InboxMessage[] };
type OutboxResponse = { configured: boolean; enabled: boolean; mode: WhatsappMode; messages: OutboxMessage[] };
type TimelineItem = { key: string; at: string; direction: 'inbound' | 'outbound'; text: string; status: string | null; receipt?: string; kind?: string; scheduled?: boolean; outbox?: OutboxMessage };

const CONVERSATIONS_KEY = ['wa-inbox-conversations'];

function time(value: string | null): string {
  if (!value) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  }).format(new Date(value));
}

/** "Sent 10:02 · Delivered 10:02 · Seen 10:41" from Meta's status callbacks; Seen only appears if the recipient has read receipts on. */
function receipt(m: InboxMessage): string {
  if (m.status === 'failed') return ' · Failed' + (m.errorTitle ? ': ' + m.errorTitle : '');
  const parts = [m.sentAt && 'Sent ' + time(m.sentAt), m.deliveredAt && 'Delivered ' + time(m.deliveredAt), m.readAt ? 'Seen ' + time(m.readAt) : 'Not seen yet'].filter(Boolean);
  return ' · ' + parts.join(' · ');
}

function preview(row: Conversation): string {
  if (row.lastMessageText) return row.lastMessageText;
  if (row.lastMessageType) return '[' + row.lastMessageType + ' message]';
  return 'No message preview';
}

export function AdminWhatsAppInbox({ enabled }: { enabled: boolean }) {
  const queryClient = useQueryClient();
  const [view, setView] = useState<'conversations' | 'scheduled' | 'knowledge'>('conversations');
  const [selectedPhone, setSelectedPhone] = useState('');
  const [filter, setFilter] = useState<'all' | 'lead' | 'collab'>('all');
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const conversations = useQuery({
    queryKey: CONVERSATIONS_KEY,
    queryFn: () => adminFetch<ConversationsResponse>('/api/admin/whatsapp/conversations'),
    enabled,
    refetchInterval: 15_000,
    retry: false,
  });
  const rows = conversations.data?.conversations ?? [];
  const outbox = useQuery({ queryKey: OUTBOX_KEY, queryFn: () => adminFetch<OutboxResponse>('/api/notifications'), enabled, refetchInterval: 30_000, retry: false });
  const outboxMessages = outbox.data?.messages ?? [];
  const staff = conversations.data?.staff ?? [];
  const roleOf = (phone: string) => rows.find((r) => r.phone === phone)?.staffRole ?? staff.find((s) => s.phone === phone)?.role ?? null;
  const phones = [...new Set([...staff.map((s) => s.phone), ...rows.map((r) => r.phone), ...outboxMessages.map((m) => m.toPhone)])].filter((phone) => {
    if (filter === 'all') return true;
    const r = rows.find((x) => x.phone === phone);
    return r?.category === filter;
  });

  const sync = useMutation({
    mutationFn: () => syncInboxes(),
    onSuccess: (res) => {
      setNotice(`Synced all inboxes: ${res.counts.lead} leads, ${res.counts.collab} collabs, ${res.counts.converted} converted.`);
      void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    },
    onError: (err) => setNotice(err instanceof Error ? err.message : 'Sync failed.'),
  });

  const selected = rows.find((row) => row.phone === selectedPhone) ?? null;
  const [busyOutboxId, setBusyOutboxId] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedPhone && phones.length) setSelectedPhone(phones[0]!);
    if (selectedPhone && phones.length && !phones.includes(selectedPhone)) setSelectedPhone(phones[0]!);
  }, [phones.join('|'), selectedPhone]);

  const messages = useQuery({
    queryKey: ['wa-inbox-messages', selectedPhone],
    queryFn: () => adminFetch<MessagesResponse>(
      '/api/admin/whatsapp/conversations/' + encodeURIComponent(selectedPhone) + '/messages',
    ),
    enabled: enabled && Boolean(selectedPhone),
    refetchInterval: 8_000,
    retry: false,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    if (selectedPhone) void queryClient.invalidateQueries({ queryKey: ['wa-inbox-messages', selectedPhone] });
    void queryClient.invalidateQueries({ queryKey: OUTBOX_KEY });
  };

  const reply = useMutation({
    mutationFn: (text: string) => adminFetch<{ sent: boolean }>(
      '/api/admin/whatsapp/conversations/' + encodeURIComponent(selectedPhone) + '/reply',
      { method: 'POST', body: JSON.stringify({ text }) },
    ),
    onSuccess: () => {
      setDraft('');
      setNotice('Message accepted by WhatsApp.');
      refresh();
    },
    onError: (error) => setNotice(error instanceof Error ? error.message : 'Could not send the message.'),
  });

  const ownership = useMutation({
    mutationFn: (action: 'takeover' | 'resume') => adminFetch<{ state: string }>(
      '/api/admin/whatsapp/conversations/' + encodeURIComponent(selectedPhone) + '/' + action,
      { method: 'POST', body: JSON.stringify({}) },
    ),
    onSuccess: (result) => {
      setNotice(result.state === 'human' ? 'You now own this conversation. AI replies are paused.' : 'AI replies are resumed for this conversation.');
      refresh();
    },
    onError: (error) => setNotice(error instanceof Error ? error.message : 'Could not change conversation ownership.'),
  });

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || !selected?.replyWindowOpen || reply.isPending) return;
    reply.mutate(text);
  }

  return (
    <section aria-label="WhatsApp inbox">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="font-serif text-2xl text-primary">Guest inbox</h2>
          <p className="mt-1 text-[13px] text-muted-foreground">Guest chats with takeover, and the outbox: every message the site sends, scheduled or sent.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => sync.mutate()} className="inline-flex items-center gap-2 rounded-full border border-border px-3 py-2 text-xs font-bold text-primary" disabled={sync.isPending}>
            Sync &amp; categorize
          </button>
          <button type="button" onClick={refresh} className="inline-flex items-center gap-2 rounded-full border border-border px-3 py-2 text-xs font-bold text-primary" disabled={conversations.isFetching || messages.isFetching || outbox.isFetching || sync.isPending}>
            <RefreshCw size={14} className={conversations.isFetching || messages.isFetching || outbox.isFetching || sync.isPending ? 'animate-spin' : ''} />
            Refresh
          </button>
        </div>
      </div>

      {notice && (
        <p role="status" className="mt-3 flex items-start justify-between gap-3 rounded-xl bg-secondary p-3 text-[13px] text-primary">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss">✕</button>
        </p>
      )}

      <div className="mt-4 overflow-hidden rounded-2xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-secondary/40 px-5 py-3">
        <div className="text-xs font-bold uppercase tracking-[.08em] text-primary">WhatsApp communications</div>
        <div className="flex gap-2" role="tablist" aria-label="WhatsApp message views">
          <button type="button" role="tab" aria-selected={view === 'conversations'} onClick={() => setView('conversations')} className={'rounded-full px-3 py-1.5 text-[11px] font-bold ' + (view === 'conversations' ? 'bg-primary text-primary-foreground' : 'border border-border text-primary')}>Conversations</button>
          <button type="button" role="tab" aria-selected={view === 'scheduled'} onClick={() => setView('scheduled')} className={'rounded-full px-3 py-1.5 text-[11px] font-bold ' + (view === 'scheduled' ? 'bg-primary text-primary-foreground' : 'border border-border text-primary')}>Scheduled & Outbox</button>
          <button type="button" role="tab" aria-selected={view === 'knowledge'} onClick={() => setView('knowledge')} className={'rounded-full px-3 py-1.5 text-[11px] font-bold ' + (view === 'knowledge' ? 'bg-primary text-primary-foreground' : 'border border-border text-primary')}>Knowledge Centre</button>
        </div>
      </div>
      {view === 'scheduled' ? <AdminWhatsAppOutbox enabled={enabled} /> : view === 'knowledge' ? <div className="p-5"><AdminWhatsAppKnowledge enabled={enabled} /></div> : <div className="grid h-[min(76vh,820px)] min-h-[560px] min-w-0 grid-rows-[minmax(0,1fr)] md:grid-cols-[minmax(230px,0.8fr)_minmax(0,1.7fr)]">
        <aside className="min-h-0 min-w-0 overflow-hidden border-b border-border md:border-b-0 md:border-r" aria-label="Conversations">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
            <p className="text-xs font-bold uppercase tracking-[.08em] text-muted-foreground">Conversations · {phones.length}</p>
            <div className="flex items-center gap-1">
              {(['all', 'lead', 'collab'] as const).map((tab) => (
                <button key={tab} type="button" onClick={() => setFilter(tab)} className={'rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ' + (filter === tab ? 'bg-primary text-primary-foreground' : 'border border-border text-muted-foreground')}>
                  {tab}
                </button>
              ))}
              <MessageSquare size={15} className="ml-1 text-muted-foreground" />
            </div>
          </div>
          {conversations.isLoading && <p className="p-4 text-sm text-muted-foreground">Loading conversations…</p>}
          {conversations.isError && <p className="p-4 text-sm text-destructive">Could not load the inbox. Refresh to try again.</p>}
          {conversations.isError && outbox.isError && <p className="p-4 text-sm text-destructive">Could not load WhatsApp conversations.</p>}
          {!conversations.isLoading && !outbox.isLoading && !phones.length && <p className="p-4 text-sm text-muted-foreground">No WhatsApp conversations yet.</p>}
          <ul className="h-[220px] divide-y divide-border overflow-y-auto overscroll-contain md:h-[calc(min(76vh,820px)-64px)]">
            {phones.map((phone) => {
              const row = rows.find((r) => r.phone === phone);
              const scheduled = outboxMessages.filter((m) => m.toPhone === phone && m.status !== 'cancelled').sort((a,b) => (b.sentAt ?? b.sendAfter).localeCompare(a.sentAt ?? a.sendAfter))[0];
              return (
              <li key={phone}>
                <button
                  type="button"
                  onClick={() => { setSelectedPhone(phone); setDraft(''); setNotice(null); }}
                  className={'w-full px-4 py-3 text-left transition-colors hover:bg-secondary/70 ' + (selectedPhone === phone ? 'bg-secondary' : '')}
                  aria-current={selectedPhone === phone ? 'true' : undefined}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-sm text-primary">
                      {roleOf(phone) ? ROLE_LABEL[roleOf(phone)!] : row?.guestName ? `${row.guestName} · ${phone}` : phone}
                    </span>
                    <span className="text-[10px] text-muted-foreground">{time(row?.lastMessageAt ?? scheduled?.sentAt ?? scheduled?.sendAfter ?? null)}</span>
                  </span>
                  <span className="mt-1 block truncate text-xs text-muted-foreground">{row ? preview(row) : scheduled ? `${scheduled.kind.replaceAll('_',' ')} · ${scheduled.status}` : 'No message preview'}</span>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <span className="inline-flex items-center gap-1 rounded-full bg-background px-2 py-1 text-[10px] font-semibold text-muted-foreground">
                      {row ? (row.state === 'human' ? <UserRound size={11} /> : <Bot size={11} />) : <Clock3 size={11} />}
                      {row ? (row.state === 'human' ? 'Human-owned' : 'AI enabled') : 'Scheduled message'}
                    </span>
                    {row?.category && (
                      <span className="inline-flex items-center rounded-full bg-secondary px-2 py-1 text-[10px] font-bold uppercase text-primary">
                        {row.category}
                      </span>
                    )}
                  </div>
                </button>
              </li>
              );
            })}
          </ul>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-col overflow-hidden">
          {!selectedPhone && <div className="grid flex-1 place-items-center p-8 text-center text-sm text-muted-foreground">Choose a conversation to view its messages.</div>}
          {selectedPhone && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
                <div>
                  <p className="font-semibold text-primary">
                    {roleOf(selectedPhone)
                      ? `${ROLE_LABEL[roleOf(selectedPhone)!]} · ${selectedPhone}`
                      : selected?.guestName
                        ? `${selected.guestName} · ${selectedPhone}`
                        : selectedPhone}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {selected?.bookingReference ? `Booking ${selected.bookingReference} · ${selected.bookingStatus ?? 'linked'} · ${selected.bookingCheckIn ?? ''} → ${selected.bookingCheckOut ?? ''}` : ''}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {selected ? (selected.replyWindowOpen ? '24-hour reply window open' : '24-hour reply window closed') : 'No incoming messages yet'}
                    {' · '}
                    {selected ? (selected.state === 'human' ? 'AI replies paused' : 'AI may respond') : 'Scheduled messages only'}
                  </p>
                </div>
                <button
                  type="button"
                  className="rounded-full border border-border px-3 py-2 text-[11px] font-bold text-primary disabled:opacity-50"
                  disabled={!selected || ownership.isPending}
                  onClick={() => selected && ownership.mutate(selected.state === 'human' ? 'resume' : 'takeover')}
                >
                  {selected?.state === 'human' ? 'Resume AI' : 'Take over'}
                </button>
              </div>

              <div className="min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto overscroll-contain bg-background/60 p-4" aria-live="polite" aria-label="Unified WhatsApp conversation timeline">
                {messages.isLoading && <p className="text-sm text-muted-foreground">Loading messages…</p>}
                {messages.isError && <p className="text-sm text-destructive">Could not load message history.</p>}
                {outbox.isError && <p className="text-sm text-destructive">Scheduled-message history could not be loaded.</p>}
                {(() => {
                  const timeline: TimelineItem[] = [
                    ...(messages.data?.messages ?? []).map((m) => ({ key: 'wa:' + m.waId, at: m.createdAt, direction: m.direction === 'outbound' ? 'outbound' as const : 'inbound' as const, text: m.text || '[' + m.type + ' message]', status: m.status, kind: m.type, receipt: m.direction === 'outbound' ? receipt(m) : undefined })),
                    ...outboxMessages.filter((m) => m.toPhone === selectedPhone && m.status !== 'cancelled' && !(m.providerMessageId && (messages.data?.messages ?? []).some((wa) => wa.waId === m.providerMessageId))).map((m) => ({ key: 'outbox:' + m.id, at: m.status === 'sent' ? (m.sentAt ?? m.sendAfter) : m.sendAfter, direction: 'outbound' as const, text: m.preview, status: m.status, kind: m.kind, scheduled: m.status === 'pending', outbox: m }))
                  ].sort((a,b) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key));
                  if (!timeline.length && !messages.isLoading) return <p className="text-sm text-muted-foreground">No message history yet.</p>;
                  return timeline.map((item) => <div key={item.key} className={'flex ' + (item.direction === 'outbound' ? 'justify-end' : 'justify-start')}>
                    <div className={'max-w-[88%] rounded-2xl px-3 py-2 ' + (item.direction === 'outbound' ? (item.outbox?.status === 'failed' ? 'border border-destructive/40 bg-destructive/5 text-foreground' : item.outbox?.status === 'draft' ? 'border border-amber-500/40 bg-amber-50 text-foreground' : item.outbox?.status === 'pending' ? 'border border-dashed border-primary/40 bg-card text-foreground' : 'bg-primary text-primary-foreground') : 'border border-border bg-card text-foreground')}>
                      {item.outbox && <p className="mb-1 text-[10px] font-bold uppercase tracking-wide">{item.kind?.replaceAll('_',' ')} · {item.outbox.status === 'pending' ? (idHeld(item.outbox) ? (item.outbox.kind === 'booking_confirmed' ? 'Goes out once ID is verified' : 'Held: waiting for ID check') : dueSoon(item.outbox) ? 'Queued — sending shortly' : 'Scheduled') : item.outbox.status === 'draft' ? 'Needs approval' : item.outbox.status === 'failed' ? 'Failed' : item.outbox.deliveryStatus ?? 'Sent'}</p>}
                      <p className="whitespace-pre-wrap break-words text-sm">{item.text}</p>
                      <p className="mt-1 text-[10px] opacity-70">{time(item.at)}{item.receipt ?? (item.status ? ' · ' + item.status : '')}</p>
                      {item.outbox?.error && <p className="mt-1 text-[11px] text-destructive">{item.outbox.error}</p>}
                      {item.outbox && (item.outbox.status === 'draft' || item.outbox.status === 'failed') && (
                        <button
                          type="button"
                          disabled={busyOutboxId !== null}
                          className="mt-2 cursor-pointer rounded-full bg-primary px-3 py-1.5 text-[10px] font-bold text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
                          onClick={async () => {
                            if (busyOutboxId !== null) return;
                            setBusyOutboxId(item.outbox!.id);
                            try {
                              await adminFetch('/api/notifications/' + item.outbox!.id + '/approve', { method: 'POST', body: '{}' });
                              setNotice('Message sent.');
                              refresh();
                            } catch (e) {
                              setNotice(e instanceof Error ? e.message : 'Could not approve message.');
                            } finally {
                              setBusyOutboxId(null);
                            }
                          }}
                        >
                          {busyOutboxId === item.outbox.id ? 'Sending…' : outbox.data?.mode === 'manual' ? 'Open in WhatsApp via Outbox' : 'Approve and send'}
                        </button>
                      )}
                      {item.outbox && item.outbox.status === 'pending' && (
                        <div className="mt-2 flex flex-wrap gap-2">
                          {outbox.data?.mode !== 'manual' && !idHeld(item.outbox) && (
                            <button
                              type="button"
                              disabled={busyOutboxId !== null}
                              className="cursor-pointer rounded-full bg-primary px-3 py-1.5 text-[10px] font-bold text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
                              onClick={async () => {
                                if (busyOutboxId !== null) return;
                                setBusyOutboxId(item.outbox!.id);
                                try {
                                  await adminFetch('/api/notifications/' + item.outbox!.id + '/approve', { method: 'POST', body: '{}' });
                                  setNotice('Message sent.');
                                  refresh();
                                } catch (e) {
                                  setNotice(e instanceof Error ? e.message : 'Could not send message.');
                                } finally {
                                  setBusyOutboxId(null);
                                }
                              }}
                            >
                              {busyOutboxId === item.outbox.id ? 'Sending…' : 'Send now'}
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={busyOutboxId !== null}
                            className="cursor-pointer rounded-full border border-border px-3 py-1.5 text-[10px] font-bold disabled:cursor-not-allowed disabled:opacity-50"
                            onClick={async () => {
                              if (busyOutboxId !== null) return;
                              setBusyOutboxId(item.outbox!.id);
                              try {
                                await adminFetch('/api/notifications/' + item.outbox!.id + '/cancel', { method: 'POST', body: '{}' });
                                setNotice('Scheduled message cancelled.');
                                refresh();
                              } catch (e) {
                                setNotice(e instanceof Error ? e.message : 'Could not cancel message.');
                              } finally {
                                setBusyOutboxId(null);
                              }
                            }}
                          >
                            Cancel scheduled message
                          </button>
                        </div>
                      )}
                    </div>
                  </div>);
                })()}
              </div>

              <form onSubmit={submit} className="border-t border-border p-3">
                {selected?.draftReply && (
                  <div className="mb-2 rounded-xl border border-border bg-secondary/50 p-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold uppercase tracking-wide text-primary">Suggested reply draft</span>
                      {selected.replyWindowOpen && (
                        <button type="button" onClick={() => setDraft(selected.draftReply!)} className="rounded-full border border-border bg-card px-2.5 py-0.5 text-[10px] font-bold text-primary">
                          Use draft
                        </button>
                      )}
                    </div>
                    <p className="mt-1 select-all whitespace-pre-wrap text-muted-foreground">{selected.draftReply}</p>
                  </div>
                )}
                {!selected?.replyWindowOpen && (
                  <p className="mb-2 text-xs text-[#A65E45]">Free-form replies are disabled because the 24-hour window has closed. Use an approved WhatsApp template instead.</p>
                )}
                <div className="flex items-end gap-2">
                  <textarea
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    rows={2}
                    maxLength={4096}
                    placeholder={selected?.replyWindowOpen ? 'Write a WhatsApp reply…' : 'Template required outside the 24-hour window'}
                    disabled={!selected?.replyWindowOpen || reply.isPending}
                    className="min-h-[54px] flex-1 resize-y rounded-xl border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary disabled:opacity-50"
                  />
                  <button type="submit" disabled={!selected?.replyWindowOpen || !draft.trim() || reply.isPending} className="inline-flex h-11 items-center gap-2 rounded-full bg-primary px-4 text-xs font-bold text-primary-foreground disabled:opacity-40">
                    <Send size={14} />
                    {reply.isPending ? 'Sending' : 'Send'}
                  </button>
                </div>
                <p className="mt-1 text-right text-[10px] text-muted-foreground">{draft.length}/4096</p>
              </form>
            </>
          )}
        </div>
      </div>}
      </div>
    </section>
  );
}
