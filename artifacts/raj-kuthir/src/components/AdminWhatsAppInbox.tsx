import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bot,
  Clock3,
  FileText,
  MapPin,
  PanelRight,
  RefreshCw,
  Search,
  Send,
  UserRound,
} from 'lucide-react';
import type { ConversationCategory, OutboxMessage, WhatsappMode } from '@workspace/admin-client';
import { syncInboxes } from '@workspace/admin-client';

import { adminFetch } from '@/lib/admin-api';
import { AdminWhatsAppOutbox, OUTBOX_KEY, OUTBOX_KIND_LABEL, dueSoon, idHeld } from '@/components/AdminWhatsAppOutbox';
import { AdminGuestFile } from '@/components/AdminGuestFile';
import { NEEDS_YOU_KEY, NeedsYou } from '@/components/NeedsYou';
import { AdminWhatsAppKnowledge } from '@/components/AdminWhatsAppKnowledge';

type CrmTab =
  | 'all'
  | 'needs_reply'
  | 'unread'
  | 'ai_queued'
  | 'human'
  | 'upcoming'
  | 'in_house'
  | 'past_guest'
  | 'lead'
  | 'collab'
  | 'converted'
  | 'window_closed'
  | 'staff';

type StayStage = 'upcoming' | 'in_house' | 'past';

type Conversation = {
  phone: string;
  guestName?: string | null;
  contactName?: string | null;
  tags?: string[];
  hostNotes?: string | null;
  unread?: boolean;
  needsReply?: boolean;
  aiQueued?: boolean;
  aiQueueError?: string | null;
  windowHoursLeft?: number;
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
  /** The guest's stay this chat is about (in house, next arrival, or latest past stay). */
  stayStage?: StayStage | null;
  stayReference?: string | null;
  stayCheckIn?: string | null;
  stayCheckOut?: string | null;
  /** The guest holds a booking that is not cancelled. */
  hasBooking?: boolean;
};

type WaMediaInfo = {
  kind: 'image' | 'document' | 'audio' | 'video' | 'sticker';
  mediaId: string;
  mimeType: string | null;
  filename: string | null;
  caption: string | null;
};

type WaLocationInfo = {
  latitude: number;
  longitude: number;
  name: string | null;
  address: string | null;
};

type InboxMessage = {
  waId: string;
  direction: string;
  type: string;
  text: string | null;
  media?: WaMediaInfo | null;
  location?: WaLocationInfo | null;
  status: string | null;
  statusAt: string | null;
  errorCode: string | null;
  errorTitle: string | null;
  createdAt: string;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  /** Who wrote it; older servers send none. */
  sentBy?: string;
};

type CrmContext = {
  phone: string;
  contactName: string | null;
  tags: string[];
  hostNotes: string | null;
  state: 'bot' | 'human';
  booking: {
    id: string;
    reference: string | null;
    source: string;
    guestName: string | null;
    checkIn: string;
    checkOut: string;
    guests: number | null;
    pets: number | null;
    status: string;
    grossPaise: number | null;
    receivedPaise: number | null;
    depositStatus: 'paid' | 'refunded' | 'pending' | 'none';
    onboardingStatus: string | null;
    verifiedDocs: number;
    totalDocs: number;
  } | null;
  latestEnquiry: {
    id: string;
    name: string;
    checkIn: string | null;
    checkOut: string | null;
    adults: number | null;
    children: number | null;
    pets: number | null;
    status: string;
    quotedTotalPaise: number | null;
    quotedAdvancePaise: number | null;
  } | null;
  aiQueue: {
    status: string;
    attempts: number;
    lastError: string | null;
    nextRetryAt: string;
  } | null;
};

type TemplateOption = {
  name: string;
  label: string;
  category?: 'utility' | 'marketing';
  attachmentKind?: 'confirmation_pdf' | 'invoice_pdf' | 'wifi_poster_pdf' | null;
  requiresUrlToken?: 'verification' | 'deposit' | null;
  requiresBooking?: boolean;
  ready?: boolean;
  notReadyReason?: string | null;
  paramLabels: string[];
  defaultParams: string[];
};


type ConversationsResponse = { conversations: Conversation[]; staff?: { role: 'caretaker' | 'management'; phone: string }[] };
const ROLE_LABEL = { caretaker: 'Caretaker', management: 'Sobuj Potro management' } as const;
type MessagesResponse = { phone: string; messages: InboxMessage[] };
type OutboxResponse = { configured: boolean; enabled: boolean; mode: WhatsappMode; messages: OutboxMessage[] };
type TimelineItem = {
  key: string;
  at: string;
  direction: 'inbound' | 'outbound';
  text: string;
  waId?: string;
  media?: WaMediaInfo | null;
  location?: WaLocationInfo | null;
  status: string | null;
  receipt?: string;
  kind?: string;
  sentBy?: string;
  scheduled?: boolean;
  outbox?: OutboxMessage;
};

const CONVERSATIONS_KEY = ['wa-inbox-conversations'];

const CANNED_SNIPPETS: Array<{ label: string; text: string }> = [
  {
    label: 'Location',
    text: 'Location (Google Maps): https://maps.app.goo.gl/aEdaJaaeEy1DZ8Ps8 — Sobuj Potro Bungalows, D-148, Bolpur, Santiniketan.',
  },
  {
    label: 'Cafe Soi',
    text: 'Cafe Soi on campus serves snacks & drinks from 10 am to 9 pm, and home-cooked meals from our caretaker (+91 78726 85558) depend on availability and need prior notice.',
  },
  {
    label: 'Deposit ₹2,500',
    text: 'Check-in is from 12 noon and check-out by 11 am. A refundable security deposit of ₹2,500 is paid online before check-in and refunded after check-out once the villa is checked.',
  },
  {
    label: 'Direct Site',
    text: 'You can check live dates, photos and book direct at https://rajkuthirhomestays.casa/#booking',
  },
  {
    label: 'House Rules',
    text: 'Please review our villa house rules here: https://rajkuthirhomestays.casa/house-rules',
  },
];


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


function receipt(m: InboxMessage): string {
  if (m.status === 'failed') return ' · Failed' + (m.errorTitle ? ': ' + m.errorTitle : '');
  const parts = [
    m.sentAt && 'Sent ' + time(m.sentAt),
    m.deliveredAt && 'Delivered ' + time(m.deliveredAt),
    m.readAt ? 'Seen ' + time(m.readAt) : 'Not seen yet',
  ].filter(Boolean);
  return parts.length ? ' · ' + parts.join(' · ') : '';
}

/** Who wrote an outbound message, as the bubble shows it. */
const SENT_BY: Record<string, string> = {
  claude: 'Claude',
  nvidia: 'NVIDIA',
  gemini: 'Gemini',
  ai: 'AI',
  owner: 'You',
  automatic: 'Automatic',
  staff_alert: 'Staff alert',
};

function preview(row: Conversation): string {
  if (row.lastMessageText) return row.lastMessageText;
  if (row.lastMessageType) return '[' + row.lastMessageType + ' message]';
  return 'No message preview';
}

/** A day like "20 Dec" for a YYYY-MM-DD stay date. */
/** A guest's photo, or a plain line when it can't be loaded (WhatsApp deletes files after 7 days; newer ones are saved). */
function ChatImage({ url, alt }: { url: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <p className="text-xs italic opacity-80">Photo not available. If it was an ID, open it from the guest&apos;s stay.</p>;
  return (
    <a href={url} target="_blank" rel="noreferrer">
      <img src={url} alt={alt} loading="lazy" onError={() => setFailed(true)} className="max-h-64 rounded-lg border border-border object-contain" />
    </a>
  );
}

function stayDay(value: string | null | undefined): string {
  if (!value) return '';
  return new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(value + 'T00:00:00Z'));
}

/** A lead whose guest already holds a live booking is a booking, not a lead. Mirrors wa-crm-rules.ts. */
function isBooked(row: Conversation): boolean {
  return row.category === 'converted' || Boolean(row.hasBooking);
}

// Mirrors matchesCrmThread in api-server/src/lib/wa-crm-rules.ts, which carries the tests.
function matchesFilter(row: Conversation | undefined, tab: CrmTab, query: string, staffRole: Conversation['staffRole'] = null): boolean {
  if (!row) return (tab === 'all' || (tab === 'staff' && Boolean(staffRole))) && !query.trim();
  // The caretaker and management are never guests: they show under All and Staff only.
  if (tab === 'staff' && !row.staffRole) return false;
  if (row.staffRole && tab !== 'all' && tab !== 'staff') return false;
  if (tab === 'needs_reply' && !row.needsReply) return false;
  if (tab === 'unread' && !row.unread) return false;
  if (tab === 'ai_queued' && !row.aiQueued) return false;
  if (tab === 'human' && row.state !== 'human') return false;
  if (tab === 'upcoming' && row.stayStage !== 'upcoming') return false;
  if (tab === 'in_house' && row.stayStage !== 'in_house') return false;
  if (tab === 'past_guest' && row.stayStage !== 'past') return false;
  if (tab === 'lead' && (row.category !== 'lead' || isBooked(row))) return false;
  if (tab === 'collab' && row.category !== 'collab') return false;
  if (tab === 'converted' && !isBooked(row)) return false;
  if (tab === 'window_closed' && (row.replyWindowOpen || Boolean(row.staffRole))) return false;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    row.phone,
    row.guestName ?? '',
    row.contactName ?? '',
    row.bookingReference ?? '',
    row.stayReference ?? '',
    row.lastMessageText ?? '',
    ...(row.tags ?? []),
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

/**
 * The WhatsApp inbox. With `phone` it shows one guest only (the Front desk's record): `pane` "chat" is the
 * conversation and composer, "file" the guest file, "both" the two side by side. Every action works the same as
 * in the full inbox.
 */
export function AdminWhatsAppInbox({ enabled, phone, pane = 'both' }: { enabled: boolean; phone?: string; pane?: 'chat' | 'file' | 'both' }) {
  const queryClient = useQueryClient();
  const embedded = phone !== undefined;
  const [view, setView] = useState<'conversations' | 'scheduled' | 'knowledge'>('conversations');
  const [selectedPhone, setSelectedPhone] = useState(phone ?? '');
  useEffect(() => {
    if (phone !== undefined) setSelectedPhone(phone);
  }, [phone]);
  const [filter, setFilter] = useState<CrmTab>('all');
  const [search, setSearch] = useState('');
  const [listLimit, setListLimit] = useState(200);
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [liveConnected, setLiveConnected] = useState(false);
  const [showCrmPanel, setShowCrmPanel] = useState(true);

  // Template & PDF Composer state (works both within and beyond 24h).
  const [showTemplatesDrawer, setShowTemplatesDrawer] = useState(false);
  const [selectedTemplate, setSelectedTemplate] = useState('');
  const [templateParams, setTemplateParams] = useState<string[]>([]);

  // Send to arbitrary number drawer state.
  const [showSendToNumberDrawer, setShowSendToNumberDrawer] = useState(false);
  const [sendToNumberPhone, setSendToNumberPhone] = useState('');
  const [sendToNumberTemplate, setSendToNumberTemplate] = useState('');
  const [sendToNumberParams, setSendToNumberParams] = useState<string[]>([]);


  const selectedPhoneRef = useRef(selectedPhone);
  selectedPhoneRef.current = selectedPhone;

  // Real-time SSE sync for instant inbox updates.
  useEffect(() => {
    if (!enabled) return;
    const es = new EventSource('/api/admin/whatsapp/stream');
    es.onopen = () => setLiveConnected(true);
    es.onerror = () => setLiveConnected(false);
    es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as { type?: string; phone?: string };
        if (data.type === 'ready') {
          setLiveConnected(true);
          return;
        }
        void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
        void queryClient.invalidateQueries({ queryKey: OUTBOX_KEY });
        void queryClient.invalidateQueries({ queryKey: NEEDS_YOU_KEY });
        const cur = selectedPhoneRef.current;
        if (cur && (!data.phone || data.phone === cur)) {
          void queryClient.invalidateQueries({ queryKey: ['wa-inbox-messages', cur] });
          void queryClient.invalidateQueries({ queryKey: ['wa-crm-context', cur] });
        }
      } catch {
        // Ignore malformed event.
      }
    };
    return () => {
      setLiveConnected(false);
      es.close();
    };
  }, [enabled, queryClient]);

  const conversations = useQuery({
    queryKey: [...CONVERSATIONS_KEY, embedded ? phone : listLimit],
    queryFn: () =>
      adminFetch<ConversationsResponse>(
        embedded ? `/api/admin/whatsapp/conversations?limit=1&phone=${encodeURIComponent(phone ?? '')}` : `/api/admin/whatsapp/conversations?limit=${listLimit}`,
      ),
    enabled,
    refetchInterval: 30_000,
    retry: false,
  });
  const rows = conversations.data?.conversations ?? [];
  const outbox = useQuery({
    queryKey: OUTBOX_KEY,
    queryFn: () => adminFetch<OutboxResponse>('/api/notifications'),
    enabled,
    refetchInterval: 30_000,
    retry: false,
  });
  const outboxMessages = outbox.data?.messages ?? [];
  const staff = conversations.data?.staff ?? [];
  const roleOf = (phone: string) => rows.find((r) => r.phone === phone)?.staffRole ?? staff.find((s) => s.phone === phone)?.role ?? null;

  const allPhones = useMemo(
    () => [...new Set([...staff.map((s) => s.phone), ...rows.map((r) => r.phone), ...outboxMessages.map((m) => m.toPhone)])],
    [staff, rows, outboxMessages],
  );

  const knownPhones = useMemo(() => new Set(allPhones), [allPhones]);

  const counts = useMemo(() => {
    const c: Record<CrmTab, number> = {
      all: allPhones.length,
      needs_reply: 0,
      unread: 0,
      ai_queued: 0,
      human: 0,
      upcoming: 0,
      in_house: 0,
      past_guest: 0,
      lead: 0,
      collab: 0,
      converted: 0,
      window_closed: 0,
      staff: 0,
    };
    for (const phone of allPhones) {
      const r = rows.find((x) => x.phone === phone);
      if (!r) {
        if (roleOf(phone)) c.staff += 1;
        continue;
      }
      if (r.staffRole) {
        c.staff += 1;
        continue;
      }
      if (r.needsReply) c.needs_reply += 1;
      if (r.unread) c.unread += 1;
      if (r.aiQueued) c.ai_queued += 1;
      if (r.state === 'human') c.human += 1;
      if (r.stayStage === 'upcoming') c.upcoming += 1;
      if (r.stayStage === 'in_house') c.in_house += 1;
      if (r.stayStage === 'past') c.past_guest += 1;
      if (r.category === 'lead' && !isBooked(r)) c.lead += 1;
      if (r.category === 'collab') c.collab += 1;
      if (isBooked(r)) c.converted += 1;
      if (!r.replyWindowOpen && !r.staffRole) c.window_closed += 1;
    }
    return c;
  }, [allPhones, rows, staff]);

  const phones = useMemo(() => {
    const matched = allPhones.filter((phone) => matchesFilter(rows.find((x) => x.phone === phone), filter, search, roleOf(phone)));
    // Stay views read best in arrival order: soonest check-in first.
    if (filter === 'upcoming' || filter === 'in_house') {
      const checkInOf = (phone: string) => rows.find((x) => x.phone === phone)?.stayCheckIn ?? '9999-12-31';
      return [...matched].sort((a, b) => checkInOf(a).localeCompare(checkInOf(b)));
    }
    return matched;
  }, [allPhones, rows, staff, filter, search]);

  const sync = useMutation({
    mutationFn: async () => {
      const [crmRes, inboxRes] = await Promise.all([
        adminFetch<{ totalGuests: number; syncedContacts: number; updatedWaConversations: number }>('/api/admin/crm/scrape', { method: 'POST' }),
        syncInboxes(),
      ]);
      return { crmRes, inboxRes };
    },
    onSuccess: ({ crmRes, inboxRes }) => {
      setNotice(
        `CRM scraped ${crmRes.totalGuests} guests (${crmRes.updatedWaConversations} WA threads enriched) · ${inboxRes.counts.lead} leads, ${inboxRes.counts.collab} collabs, ${inboxRes.counts.converted} converted.`,
      );
      void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      void queryClient.invalidateQueries({ queryKey: ['/api/contacts'] });
    },
    onError: (err) => setNotice(err instanceof Error ? err.message : 'Sync failed.'),
  });

  const selected = rows.find((row) => row.phone === selectedPhone) ?? null;
  const [busyOutboxId, setBusyOutboxId] = useState<string | null>(null);

  useEffect(() => {
    if (embedded) return;
    if (!selectedPhone && phones.length) setSelectedPhone(phones[0]!);
    if (selectedPhone && phones.length && !phones.includes(selectedPhone)) setSelectedPhone(phones[0]!);
  }, [phones.join('|'), selectedPhone]);

  const messages = useQuery({
    queryKey: ['wa-inbox-messages', selectedPhone],
    queryFn: () => adminFetch<MessagesResponse>('/api/admin/whatsapp/conversations/' + encodeURIComponent(selectedPhone) + '/messages?limit=150'),
    enabled: enabled && Boolean(selectedPhone),
    refetchInterval: 30_000,
    retry: false,
  });

  const crmContext = useQuery({
    queryKey: ['wa-crm-context', selectedPhone],
    queryFn: () => adminFetch<CrmContext>('/api/admin/whatsapp/conversations/' + encodeURIComponent(selectedPhone) + '/context'),
    enabled: enabled && Boolean(selectedPhone) && !roleOf(selectedPhone),
    refetchInterval: 30_000,
    retry: false,
  });

  const templateList = useQuery({
    queryKey: ['wa-crm-templates', selectedPhone],
    queryFn: () => adminFetch<{ templates: TemplateOption[] }>('/api/admin/whatsapp/templates?phone=' + encodeURIComponent(selectedPhone)),
    enabled: enabled && Boolean(selectedPhone),
    retry: false,
  });



  // Preselect first template cleanly when template list refreshes for selected guest.
  useEffect(() => {
    const list = templateList.data?.templates ?? [];
    if (!list.length) return;
    const chosen = list.find((t) => t.name === selectedTemplate) ?? list[0]!;
    setSelectedTemplate(chosen.name);
    setTemplateParams(chosen.defaultParams);
  }, [templateList.data, selectedPhone]);

  // Auto-mark thread read when opened with unread messages.
  useEffect(() => {
    if (!enabled || !selectedPhone || !selected?.unread) return;
    void adminFetch('/api/admin/whatsapp/conversations/' + encodeURIComponent(selectedPhone) + '/read', {
      method: 'POST',
      body: '{}',
    })
      .then(() => queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY }))
      .catch(() => undefined);
  }, [enabled, selectedPhone, selected?.unread, queryClient]);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    if (selectedPhone) {
      void queryClient.invalidateQueries({ queryKey: ['wa-inbox-messages', selectedPhone] });
      void queryClient.invalidateQueries({ queryKey: ['wa-crm-context', selectedPhone] });
      void queryClient.invalidateQueries({ queryKey: ['wa-crm-templates', selectedPhone] });
    }
    void queryClient.invalidateQueries({ queryKey: OUTBOX_KEY });
    void queryClient.invalidateQueries({ queryKey: NEEDS_YOU_KEY });
  };

  const reply = useMutation({
    mutationFn: (text: string) =>
      adminFetch<{ sent: boolean }>('/api/admin/whatsapp/conversations/' + encodeURIComponent(selectedPhone) + '/reply', {
        method: 'POST',
        body: JSON.stringify({ text }),
      }),
    onSuccess: () => {
      setDraft('');
      setNotice('Message accepted by WhatsApp.');
      refresh();
    },
    onError: (error) => setNotice(error instanceof Error ? error.message : 'Could not send the message.'),
  });

  const sendTpl = useMutation({
    mutationFn: (input: { templateName: string; params: string[]; bookingId?: string | null }) =>
      adminFetch<{ sent: boolean }>('/api/admin/whatsapp/send-template', {
        method: 'POST',
        body: JSON.stringify({
          phone: selectedPhone,
          templateName: input.templateName,
          params: input.params,
          ...(input.bookingId ? { bookingId: input.bookingId } : {}),
        }),
      }),
    onSuccess: () => {
      setNotice('Approved template sent.');
      setShowTemplatesDrawer(false);
      refresh();
    },
    onError: (error) => setNotice(error instanceof Error ? error.message : 'Template send failed.'),
  });

  const sendToNumber = useMutation({
    mutationFn: (input: { phone: string; templateName: string; params: string[] }) =>
      adminFetch<{ sent: boolean }>('/api/admin/whatsapp/send-template', {
        method: 'POST',
        body: JSON.stringify({
          phone: input.phone,
          templateName: input.templateName,
          params: input.params,
        }),
      }),
    onSuccess: () => {
      setNotice('Template sent to ' + sendToNumberPhone);
      setShowSendToNumberDrawer(false);
      setSendToNumberPhone('');
      refresh();
    },
    onError: (error) => setNotice(error instanceof Error ? error.message : 'Template send failed.'),
  });

  const ownership = useMutation({
    mutationFn: (action: 'takeover' | 'resume') =>
      adminFetch<{ state: string }>('/api/admin/whatsapp/conversations/' + encodeURIComponent(selectedPhone) + '/' + action, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: (result) => {
      setNotice(result.state === 'human' ? 'You now own this conversation. AI replies are paused.' : 'AI replies are resumed for this conversation.');
      refresh();
    },
    onError: (error) => setNotice(error instanceof Error ? error.message : 'Could not change conversation ownership.'),
  });

  const saveCrm = useMutation({
    mutationFn: (patch: { contactName?: string; hostNotes?: string; tags?: string[]; assignedBookingId?: string | null }) =>
      adminFetch<CrmContext>('/api/admin/whatsapp/conversations/' + encodeURIComponent(selectedPhone) + '/crm', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    onSuccess: () => {
      setNotice('Guest CRM details saved.');
      refresh();
    },
    onError: (error) => setNotice(error instanceof Error ? error.message : 'Could not save CRM details.'),
  });


  const failedForGuest = useMemo(
    () =>
      outboxMessages
        // Failed to send, or sent but WhatsApp could not deliver it: both resend the same way.
        .filter((m) => m.toPhone === selectedPhone && (m.status === 'failed' || (m.status === 'sent' && m.deliveryStatus === 'failed')))
        .map((m) => ({ id: m.id, label: OUTBOX_KIND_LABEL[m.kind] })),
    [outboxMessages, selectedPhone],
  );

  async function resendOutbox(id: string) {
    if (busyOutboxId !== null) return;
    setBusyOutboxId(id);
    try {
      await adminFetch('/api/notifications/' + id + '/approve', { method: 'POST', body: '{}' });
      setNotice('Message sent again.');
      refresh();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not resend the message.');
    } finally {
      setBusyOutboxId(null);
    }
  }

  // Opens the chat's template composer on the ID upload or deposit link template, for the owner to check and send.
  function openTemplateFor(kind: 'verification' | 'deposit') {
    const tpl = (templateList.data?.templates ?? []).find((t) => t.requiresUrlToken === kind && t.ready !== false);
    if (!tpl) {
      setNotice(kind === 'deposit' ? 'No approved deposit link template is ready yet.' : 'No approved ID upload template is ready yet.');
      return;
    }
    setSelectedTemplate(tpl.name);
    setTemplateParams(tpl.defaultParams);
    setShowTemplatesDrawer(true);
  }

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || !selected?.replyWindowOpen || reply.isPending) return;
    reply.mutate(text);
  }

  const activeTemplate = (templateList.data?.templates ?? []).find((t) => t.name === selectedTemplate);

  const centerPane = (
    <>
            {/* CENTER PANE: Timeline + Inline Media + Dual-Mode Composer */}
            <div className="flex min-h-0 min-w-0 flex-col overflow-hidden border-border xl:border-r">
              {!selectedPhone ? (
                <div className="grid flex-1 place-items-center p-8 text-center text-sm text-muted-foreground">
                  Choose a conversation to view its messages.
                </div>
              ) : (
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
                        {selected?.bookingReference ? `Booking ${selected.bookingReference} · ${selected.bookingStatus ?? 'linked'} · ${selected.bookingCheckIn ?? ''} → ${selected.bookingCheckOut ?? ''}` : 'No linked booking yet'}
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {selected
                          ? selected.replyWindowOpen
                            ? `24h window open (${selected.windowHoursLeft ?? 0}h left)`
                            : '24h window closed — template required'
                          : 'No incoming messages yet'}
                        {' · '}
                        {selected ? (selected.state === 'human' ? 'AI paused (human-owned)' : 'AI active') : 'Scheduled only'}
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
                        ...(messages.data?.messages ?? []).map((m) => ({
                          key: 'wa:' + m.waId,
                          waId: m.waId,
                          at: m.createdAt,
                          direction: m.direction === 'outbound' ? ('outbound' as const) : ('inbound' as const),
                          text: m.text || (m.media || m.location ? '' : '[' + m.type + ' message]'),
                          media: m.media ?? null,
                          location: m.location ?? null,
                          status: m.status,
                          kind: m.type,
                          receipt: m.direction === 'outbound' ? receipt(m) : undefined,
                          sentBy: m.direction === 'outbound' ? m.sentBy : undefined,
                        })),
                        ...outboxMessages
                          .filter((m) => m.toPhone === selectedPhone && m.status !== 'cancelled' && !(m.providerMessageId && (messages.data?.messages ?? []).some((wa) => wa.waId === m.providerMessageId)))
                          .map((m) => ({
                            key: 'outbox:' + m.id,
                            at: m.status === 'sent' ? (m.sentAt ?? m.sendAfter) : m.sendAfter,
                            direction: 'outbound' as const,
                            text: m.preview,
                            status: m.status,
                            kind: m.kind,
                            scheduled: m.status === 'pending',
                            sentBy: 'automatic',
                            outbox: m,
                          })),
                      ].sort((a, b) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key));
                      if (!timeline.length && !messages.isLoading) return <p className="text-sm text-muted-foreground">No message history yet.</p>;
                      return timeline.map((item) => {
                        const mediaUrl = item.waId && item.media ? `/api/admin/whatsapp/media/${encodeURIComponent(item.waId)}` : null;
                        // Not sent, or sent and not delivered: red, never mistaken for a sent message.
                        const failed =
                          item.direction === 'outbound' &&
                          (item.outbox?.status === 'failed' || item.outbox?.deliveryStatus === 'failed' || item.status === 'failed');
                        return (
                          <div key={item.key} className={'flex ' + (item.direction === 'outbound' ? 'justify-end' : 'justify-start')}>
                            <div
                              className={
                                'max-w-[88%] rounded-2xl px-3 py-2 ' +
                                (item.direction === 'outbound'
                                  ? failed
                                    ? 'border-2 border-destructive bg-destructive/10 text-foreground'
                                    : item.outbox?.status === 'draft'
                                      ? 'border border-amber-500/40 bg-amber-50 text-foreground'
                                      : item.outbox?.status === 'pending'
                                        ? 'border border-dashed border-primary/40 bg-card text-foreground'
                                        : 'bg-primary text-primary-foreground'
                                  : 'border border-border bg-card text-foreground')
                              }
                            >
                              {item.outbox && (
                                <p className={'mb-1 text-[10px] font-bold uppercase tracking-wide' + (failed ? ' text-destructive' : '')}>
                                  {item.kind?.replaceAll('_', ' ')} ·{' '}
                                  {item.outbox.status === 'pending'
                                    ? idHeld(item.outbox)
                                      ? item.outbox.kind === 'booking_confirmed'
                                        ? 'Goes out once ID is verified'
                                        : 'Held: waiting for ID check'
                                      : dueSoon(item.outbox)
                                        ? 'Queued — sending shortly'
                                        : 'Scheduled'
                                    : item.outbox.status === 'draft'
                                      ? 'Needs approval'
                                      : item.outbox.status === 'failed'
                                        ? 'Not sent'
                                        : item.outbox.deliveryStatus === 'failed'
                                          ? 'Not delivered'
                                          : item.outbox.deliveryStatus ?? 'Sent'}
                                </p>
                              )}

                              {mediaUrl && item.media && (
                                <div className="mb-1.5">
                                  {(item.media.kind === 'image' || item.media.kind === 'sticker') && (
                                    <ChatImage url={mediaUrl} alt={item.media.caption || 'Guest image'} />
                                  )}
                                  {item.media.kind === 'audio' && <audio controls preload="none" src={mediaUrl} className="max-w-full" />}
                                  {item.media.kind === 'video' && <video controls preload="none" src={mediaUrl} className="max-h-64 rounded-lg" />}
                                  {item.media.kind === 'document' && (
                                    <a href={mediaUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background/80 px-2.5 py-1.5 text-xs font-semibold text-primary underline">
                                      <FileText size={13} />
                                      {item.media.filename || 'Open document'}
                                    </a>
                                  )}
                                </div>
                              )}

                              {item.location && (
                                <a
                                  href={`https://maps.google.com/?q=${item.location.latitude},${item.location.longitude}`}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="mb-1 inline-flex items-center gap-1 text-xs font-semibold underline"
                                >
                                  <MapPin size={13} />
                                  {item.location.name || item.location.address || `${item.location.latitude}, ${item.location.longitude}`}
                                </a>
                              )}

                              {item.text && <p className="whitespace-pre-wrap break-words text-sm">{item.text}</p>}
                              <p className={'mt-1 text-[10px] ' + (failed ? 'font-semibold text-destructive' : 'opacity-70')}>
                                {time(item.at)}
                                {item.sentBy && SENT_BY[item.sentBy] ? ' · ' + SENT_BY[item.sentBy] : ''}
                                {item.receipt ?? (item.status ? ' · ' + item.status : '')}
                              </p>
                              {item.outbox?.error && <p className="mt-1 text-[12px] font-medium text-destructive">{item.outbox.error}</p>}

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

                              {item.outbox && item.outbox.status === 'sent' && item.outbox.deliveryStatus === 'failed' && outbox.data?.mode !== 'manual' && (
                                <button
                                  type="button"
                                  disabled={busyOutboxId !== null}
                                  className="mt-2 cursor-pointer rounded-full bg-primary px-3 py-1.5 text-[10px] font-bold text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
                                  onClick={async () => {
                                    if (busyOutboxId !== null) return;
                                    setBusyOutboxId(item.outbox!.id);
                                    try {
                                      await adminFetch('/api/notifications/' + item.outbox!.id + '/approve', { method: 'POST', body: '{}' });
                                      setNotice('Sent again.');
                                      refresh();
                                    } catch (e) {
                                      setNotice(e instanceof Error ? e.message : 'Could not resend message.');
                                    } finally {
                                      setBusyOutboxId(null);
                                    }
                                  }}
                                >
                                  {busyOutboxId === item.outbox.id ? 'Sending…' : 'Resend'}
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
                          </div>
                        );
                      });
                    })()}
                  </div>

                  {(() => {
                    const tplOptions = templateList.data?.templates ?? [];
                    const selectTemplate = (tpl: TemplateOption) => {
                      setSelectedTemplate(tpl.name);
                      setTemplateParams(tpl.defaultParams);
                      setShowTemplatesDrawer(true);
                    };
                    const quickTemplates = tplOptions.slice(0, 6);
                    const templateComposer = (
                      <div className="border-t border-border bg-secondary/20 p-3">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <p className="text-xs font-semibold text-primary">
                            {selected?.replyWindowOpen
                              ? 'Send approved WhatsApp template / PDF (works inside & outside 24h):'
                              : '24-hour window closed — send an approved WhatsApp template or PDF:'}
                          </p>
                          {selected?.replyWindowOpen && (
                            <button
                              type="button"
                              onClick={() => setShowTemplatesDrawer(false)}
                              className="text-[11px] font-semibold text-muted-foreground hover:text-primary"
                            >
                              Hide
                            </button>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <select
                            value={selectedTemplate}
                            onChange={(e) => {
                              const next = tplOptions.find((t) => t.name === e.target.value);
                              setSelectedTemplate(e.target.value);
                              if (next) setTemplateParams(next.defaultParams);
                            }}
                            className="flex-1 rounded-xl border border-border bg-background px-3 py-1.5 text-xs outline-none"
                          >
                            {tplOptions.map((t) => (
                              <option key={t.name} value={t.name}>
                                {t.attachmentKind ? '📄 ' : t.requiresUrlToken ? '🔗 ' : ''}{t.label} ({t.name}){t.ready === false ? ' — needs booking' : ''}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            disabled={!selectedTemplate || sendTpl.isPending || activeTemplate?.ready === false}
                            onClick={() =>
                              sendTpl.mutate({
                                templateName: selectedTemplate,
                                params: templateParams,
                                bookingId: crmContext.data?.booking?.id ?? selected?.assignedBookingId ?? null,
                              })
                            }
                            className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-bold text-primary-foreground disabled:opacity-40"
                          >
                            <Send size={12} />
                            {sendTpl.isPending ? 'Sending…' : activeTemplate?.attachmentKind ? 'Generate PDF & Send' : 'Send template'}
                          </button>
                        </div>
                        {activeTemplate && (
                          <div className="mt-2 space-y-1.5">
                            <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                              {activeTemplate.attachmentKind && (
                                <span className="rounded-full bg-primary/10 px-2 py-0.5 font-semibold text-primary">
                                  📄 Auto-attaches {activeTemplate.attachmentKind === 'confirmation_pdf' ? 'Booking Confirmation + House Rules PDF' : activeTemplate.attachmentKind === 'invoice_pdf' ? 'Guest Invoice PDF' : 'Wi-Fi Poster + House Rules PDF'}
                                </span>
                              )}
                              {activeTemplate.requiresUrlToken && (
                                <span className="rounded-full bg-secondary px-2 py-0.5 font-semibold text-primary">
                                  🔗 Auto-attaches {activeTemplate.requiresUrlToken === 'verification' ? 'Upload ID link' : 'Pay ₹2,500 Deposit link'}
                                </span>
                              )}
                              {activeTemplate.category === 'marketing' && (
                                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 font-semibold text-amber-800">
                                  Marketing template
                                </span>
                              )}
                            </div>
                            {activeTemplate.ready === false && activeTemplate.notReadyReason && (
                              <p className="text-[11px] font-medium text-[#A65E45]">{activeTemplate.notReadyReason}</p>
                            )}
                            <div className="grid gap-1.5 sm:grid-cols-2">
                              {activeTemplate.paramLabels.map((lbl, idx) => (
                                <input
                                  key={lbl}
                                  type="text"
                                  value={templateParams[idx] ?? ''}
                                  onChange={(e) =>
                                    setTemplateParams((prev) => prev.map((v, i) => (i === idx ? e.target.value : v)))
                                  }
                                  placeholder={lbl}
                                  className="rounded-lg border border-border bg-background px-2.5 py-1 text-xs outline-none focus:border-primary"
                                />
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    );

                    // Send to arbitrary number composer
                    const activeSendToNumberTemplate = tplOptions.find((t) => t.name === sendToNumberTemplate);
                    const sendToNumberComposer = (
                      <div className="border-t border-border bg-secondary/20 p-3">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <p className="text-xs font-semibold text-primary">
                            Send WhatsApp template to any phone number (works inside & outside 24h):
                          </p>
                          <button
                            type="button"
                            onClick={() => setShowSendToNumberDrawer(false)}
                            className="text-[11px] font-semibold text-muted-foreground hover:text-primary"
                          >
                            Hide
                          </button>
                        </div>
                        <div className="space-y-2">
                          <input
                            type="tel"
                            placeholder="Phone (E.164, e.g. 919876543210)"
                            value={sendToNumberPhone}
                            onChange={(e) => setSendToNumberPhone(e.target.value)}
                            className="w-full rounded-lg border border-border bg-background px-3 py-1.5 text-xs outline-none focus:border-primary"
                          />
                          <select
                            value={sendToNumberTemplate}
                            onChange={(e) => {
                              const next = tplOptions.find((t) => t.name === e.target.value);
                              setSendToNumberTemplate(e.target.value);
                              if (next) setSendToNumberParams(next.defaultParams);
                            }}
                            className="w-full rounded-xl border border-border bg-background px-3 py-1.5 text-xs outline-none"
                          >
                            {tplOptions.map((t) => (
                              <option key={t.name} value={t.name}>
                                {t.attachmentKind ? '📄 ' : t.requiresUrlToken ? '🔗 ' : ''}{t.label} ({t.name}){t.ready === false ? ' — needs booking' : ''}
                              </option>
                            ))}
                          </select>
                          <div className="grid gap-1.5 sm:grid-cols-2">
                            {activeSendToNumberTemplate?.paramLabels.map((lbl, idx) => (
                              <input
                                key={lbl}
                                type="text"
                                value={sendToNumberParams[idx] ?? ''}
                                onChange={(e) =>
                                  setSendToNumberParams((prev) => prev.map((v, i) => (i === idx ? e.target.value : v)))
                                }
                                placeholder={lbl}
                                className="rounded-lg border border-border bg-background px-2.5 py-1 text-xs outline-none focus:border-primary"
                              />
                            ))}
                          </div>
                          <button
                            type="button"
                            disabled={!sendToNumberPhone || !sendToNumberTemplate || sendToNumber.isPending}
                            onClick={() =>
                              sendToNumber.mutate({
                                phone: sendToNumberPhone,
                                templateName: sendToNumberTemplate,
                                params: sendToNumberParams,
                              })
                            }
                            className="w-full inline-flex items-center justify-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-bold text-primary-foreground disabled:opacity-40"
                          >
                            <Send size={12} />
                            {sendToNumber.isPending ? 'Sending…' : 'Send to ' + sendToNumberPhone}
                          </button>
                        </div>
                      </div>
                    );

                    if (!selected?.replyWindowOpen) return templateComposer;

                    return (
                      <>
                        {showTemplatesDrawer && templateComposer}
                        <form onSubmit={submit} className="border-t border-border p-3">
                          {selected?.draftReply && (
                            <div className="mb-2 rounded-xl border border-border bg-secondary/50 p-2.5 text-xs">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-bold uppercase tracking-wide text-primary">AI suggested draft</span>
                                <button type="button" onClick={() => setDraft(selected.draftReply!)} className="rounded-full border border-border bg-card px-2.5 py-0.5 text-[10px] font-bold text-primary">
                                  Use draft
                                </button>
                              </div>
                              <p className="mt-1 select-all whitespace-pre-wrap text-muted-foreground">{selected.draftReply}</p>
                            </div>
                          )}
                          <div className="mb-2 flex flex-wrap gap-1">
                            {CANNED_SNIPPETS.map((s) => (
                              <button
                                key={s.label}
                                type="button"
                                onClick={() => setDraft((prev) => (prev.trim() ? `${prev.trim()}\n${s.text}` : s.text))}
                                className="rounded-full border border-border bg-background px-2.5 py-0.5 text-[10px] font-semibold text-primary hover:bg-secondary"
                              >
                                + {s.label}
                              </button>
                            ))}
                            {quickTemplates.map((tpl) => (
                              <button
                                key={tpl.name}
                                type="button"
                                onClick={() => selectTemplate(tpl)}
                                className={'rounded-full border px-2.5 py-0.5 text-[10px] font-semibold transition-colors ' + (showTemplatesDrawer && selectedTemplate === tpl.name ? 'border-primary bg-primary text-primary-foreground' : 'border-primary/30 bg-primary/5 text-primary hover:bg-primary/15')}
                              >
                                {tpl.attachmentKind ? '📄 ' : tpl.requiresUrlToken ? '🔗 ' : ''}{tpl.label}
                              </button>
                            ))}
                            <button
                              type="button"
                              onClick={() => setShowTemplatesDrawer((v) => !v)}
                              className="rounded-full border border-border bg-secondary/60 px-2.5 py-0.5 text-[10px] font-bold text-primary hover:bg-secondary"
                            >
                              {showTemplatesDrawer ? 'Close templates' : `All templates & PDFs (${tplOptions.length})`}
                            </button>
                            <button
                              type="button"
                              onClick={() => setShowSendToNumberDrawer((v) => !v)}
                              className="rounded-full border border-border bg-secondary/60 px-2.5 py-0.5 text-[10px] font-bold text-primary hover:bg-secondary ml-1"
                            >
                              {showSendToNumberDrawer ? 'Close send-to-number' : `Send to new number`}
                            </button>
                          </div>
                          <div className="flex items-end gap-2">
                            <textarea
                              value={draft}
                              onChange={(event) => setDraft(event.target.value)}
                              onKeyDown={(e) => {
                                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && draft.trim() && !reply.isPending) {
                                  e.preventDefault();
                                  reply.mutate(draft.trim());
                                }
                              }}
                              rows={2}
                              maxLength={4096}
                              placeholder="Write a WhatsApp reply… (Ctrl+Enter to send)"
                              disabled={reply.isPending}
                              className="min-h-[54px] flex-1 resize-y rounded-xl border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary disabled:opacity-50"
                            />
                            <button type="submit" disabled={!draft.trim() || reply.isPending} className="inline-flex h-11 items-center gap-2 rounded-full bg-primary px-4 text-xs font-bold text-primary-foreground disabled:opacity-40">
                              <Send size={14} />
                              {reply.isPending ? 'Sending' : 'Send'}
                            </button>
                          </div>
                          <p className="mt-1 text-right text-[10px] text-muted-foreground">{draft.length}/4096</p>
                        </form>
                      </>
                    );
                  })()}
                </>
              )}
            </div>
    </>
  );
  const filePane = (
    <>
            {/* RIGHT PANE: Guest 360 CRM Inspector */}
            <aside className={(showCrmPanel ? 'flex' : 'hidden xl:flex') + ' min-h-0 min-w-0 flex-col overflow-y-auto bg-card p-6'} aria-label="Guest file">
              {!selectedPhone ? (
                <p className="text-sm text-muted-foreground">Pick a chat to see the guest's file.</p>
              ) : (
                <>
                  {crmContext.data?.aiQueue && (
                    <p className="mb-4 text-sm text-amber">
                      Hermes will retry this reply ({crmContext.data.aiQueue.attempts} tries so far, next at {time(crmContext.data.aiQueue.nextRetryAt)}).
                    </p>
                  )}
                  {roleOf(selectedPhone) ? (
                    <div className="text-sm">
                      <h2 className="font-serif text-xl text-primary">{ROLE_LABEL[roleOf(selectedPhone)!]}</h2>
                      <p className="mt-2 text-muted-foreground">
                        This number is staff, not a guest. Hermes doesn't reply here, and it never counts as a guest, a lead or a booking. Caretaker alerts and ID packs sent to it show in the chat.
                      </p>
                      <p className="mt-2 text-muted-foreground">The number comes from Settings (caretaker) and the MANAGEMENT_WHATSAPP variable (management).</p>
                    </div>
                  ) : (
                  <AdminGuestFile
                    phone={selectedPhone}
                    ctx={crmContext.data}
                    loading={crmContext.isLoading}
                    failed={failedForGuest}
                    busyMessageId={busyOutboxId}
                    replyWindowOpen={Boolean(selected?.replyWindowOpen)}
                    saving={saveCrm.isPending}
                    onResend={(id) => void resendOutbox(id)}
                    onOpenTemplate={openTemplateFor}
                    onSave={(patch) => saveCrm.mutateAsync(patch)}
                    onInsertDraft={setDraft}
                    onNotice={setNotice}
                  />
                  )}
                </>
              )}
            </aside>
    </>
  );

  if (embedded) {
    return (
      <section
        aria-label="WhatsApp"
        className={'flex min-w-0 flex-col ' + (pane === 'both' ? 'xl:h-[min(78vh,820px)] xl:min-h-[560px]' : 'h-[min(78vh,820px)] min-h-[560px]')}
      >
        {notice && (
          <p role="status" className="m-3 flex items-start justify-between gap-3 rounded-xl bg-secondary p-3 text-[13px] text-primary">
            <span>{notice}</span>
            <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss">✕</button>
          </p>
        )}
        {pane === 'both' ? (
          <div className="grid min-h-0 min-w-0 flex-1 grid-rows-[min(72vh,680px)_auto] xl:grid-cols-[minmax(0,1.5fr)_minmax(300px,1fr)] xl:grid-rows-[minmax(0,1fr)]">
            {centerPane}
            {filePane}
          </div>
        ) : pane === 'file' ? (
          filePane
        ) : (
          centerPane
        )}
      </section>
    );
  }

  return (
    <section aria-label="WhatsApp CRM">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="font-serif text-2xl text-primary">WhatsApp CRM &amp; Inbox</h2>
            <span className={'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[10px] font-bold ' + (liveConnected ? 'bg-emerald-500/15 text-emerald-700' : 'bg-secondary text-muted-foreground')}>
              <span className={'h-1.5 w-1.5 rounded-full ' + (liveConnected ? 'bg-emerald-500 animate-pulse' : 'bg-muted-foreground')} />
              {liveConnected ? 'Live sync' : 'Polling'}
            </span>
          </div>
          <p className="mt-1 text-[13px] text-muted-foreground">Real-time synced guest conversations, inline media, templates, AI queue recovery, and booking CRM.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => setShowCrmPanel((v) => !v)} className="inline-flex items-center gap-1.5 rounded-full border border-border px-3 py-2 text-xs font-bold text-primary xl:hidden">
            <PanelRight size={14} />
            {showCrmPanel ? 'Hide guest file' : 'Guest file'}
          </button>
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

      <div className="mt-4">
        <NeedsYou
          enabled={enabled}
          knownPhones={knownPhones}
          onOpen={(phone) => {
            setView('conversations');
            setFilter('all');
            setSearch('');
            setSelectedPhone(phone);
            setShowCrmPanel(true);
          }}
        />
      </div>

      <div className="mt-4 overflow-hidden rounded-2xl border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-secondary/40 px-5 py-3">
          <div className="text-xs font-bold uppercase tracking-[.08em] text-primary">WhatsApp communications</div>
          <div className="flex gap-2" role="tablist" aria-label="WhatsApp message views">
            <button type="button" role="tab" aria-selected={view === 'conversations'} onClick={() => setView('conversations')} className={'rounded-full px-3 py-1.5 text-[11px] font-bold ' + (view === 'conversations' ? 'bg-primary text-primary-foreground' : 'border border-border text-primary')}>Conversations</button>
            <button type="button" role="tab" aria-selected={view === 'scheduled'} onClick={() => setView('scheduled')} className={'rounded-full px-3 py-1.5 text-[11px] font-bold ' + (view === 'scheduled' ? 'bg-primary text-primary-foreground' : 'border border-border text-primary')}>Scheduled &amp; Outbox</button>
            <button type="button" role="tab" aria-selected={view === 'knowledge'} onClick={() => setView('knowledge')} className={'rounded-full px-3 py-1.5 text-[11px] font-bold ' + (view === 'knowledge' ? 'bg-primary text-primary-foreground' : 'border border-border text-primary')}>Knowledge Centre</button>
          </div>
        </div>

        {view === 'scheduled' ? (
          <AdminWhatsAppOutbox enabled={enabled} />
        ) : view === 'knowledge' ? (
          <div className="p-5"><AdminWhatsAppKnowledge enabled={enabled} /></div>
        ) : (
          <div className="grid h-[min(80vh,860px)] min-h-[600px] min-w-0 grid-rows-[minmax(0,1fr)] md:grid-cols-[minmax(250px,0.85fr)_minmax(0,1.55fr)] xl:grid-cols-[minmax(260px,0.82fr)_minmax(0,1.45fr)_minmax(280px,0.9fr)]">
            {/* LEFT PANE: Searchable queue & pipeline tabs */}
            <aside className="flex min-h-0 min-w-0 flex-col overflow-hidden border-b border-border md:border-b-0 md:border-r" aria-label="Conversations">
              <div className="space-y-2 border-b border-border px-3.5 py-3">
                <div className="relative">
                  <Search size={13} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search name, phone, RK ref, tag…"
                    className="w-full rounded-full border border-border bg-background py-1.5 pl-8 pr-3 text-xs outline-none focus:border-primary"
                  />
                </div>
                <div className="flex flex-wrap gap-1">
                  {([
                    ['all', `All ${counts.all}`],
                    ['needs_reply', `Needs reply ${counts.needs_reply}`],
                    ['unread', `Unread ${counts.unread}`],
                    ['upcoming', `Upcoming bookings ${counts.upcoming}`],
                    ['in_house', `In house ${counts.in_house}`],
                    ['past_guest', `Past guests ${counts.past_guest}`],
                    ['ai_queued', `AI queued ${counts.ai_queued}`],
                    ['human', `Human ${counts.human}`],
                    ['lead', `Open leads ${counts.lead}`],
                    ['collab', `Collab ${counts.collab}`],
                    ['converted', `Booked ${counts.converted}`],
                    ['window_closed', `24h closed ${counts.window_closed}`],
                    ['staff', `Staff ${counts.staff}`],
                  ] as [CrmTab, string][]).map(([tab, label]) => (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => setFilter(tab)}
                      className={'rounded-full px-2 py-0.5 text-[10px] font-bold ' + (filter === tab ? 'bg-primary text-primary-foreground' : 'border border-border text-muted-foreground hover:text-primary')}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {conversations.isLoading && <p className="p-4 text-sm text-muted-foreground">Loading conversations…</p>}
              {conversations.isError && <p className="p-4 text-sm text-destructive">Could not load the inbox. Refresh to try again.</p>}
              {!conversations.isLoading && !outbox.isLoading && !phones.length && (
                <p className="p-4 text-sm text-muted-foreground">No matching conversations.</p>
              )}

              <ul className="min-h-0 flex-1 divide-y divide-border overflow-y-auto overscroll-contain">
                {phones.map((phone) => {
                  const row = rows.find((r) => r.phone === phone);
                  const scheduled = outboxMessages
                    .filter((m) => m.toPhone === phone && m.status !== 'cancelled')
                    .sort((a, b) => (b.sentAt ?? b.sendAfter).localeCompare(a.sentAt ?? a.sendAfter))[0];
                  return (
                    <li key={phone}>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedPhone(phone);
                          setDraft('');
                          setNotice(null);
                        }}
                        className={'w-full px-4 py-3 text-left transition-colors hover:bg-secondary/70 ' + (selectedPhone === phone ? 'bg-secondary' : '')}
                        aria-current={selectedPhone === phone ? 'true' : undefined}
                      >
                        <span className="flex items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-primary">
                            {row?.unread && <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" title="Unread" />}
                            <span className="truncate">
                              {roleOf(phone) ? ROLE_LABEL[roleOf(phone)!] : row?.guestName ? `${row.guestName} · ${phone}` : phone}
                            </span>
                          </span>
                          <span className="shrink-0 text-[10px] text-muted-foreground">{time(row?.lastMessageAt ?? scheduled?.sentAt ?? scheduled?.sendAfter ?? null)}</span>
                        </span>
                        <span className="mt-1 block truncate text-xs text-muted-foreground">
                          {row ? preview(row) : scheduled ? `${scheduled.kind.replaceAll('_', ' ')} · ${scheduled.status}` : 'No message preview'}
                        </span>
                        <div className="mt-2 flex flex-wrap gap-1">
                          <span className="inline-flex items-center gap-1 rounded-full bg-background px-2 py-0.5 text-[10px] font-semibold text-muted-foreground">
                            {row ? (row.state === 'human' ? <UserRound size={10} /> : <Bot size={10} />) : <Clock3 size={10} />}
                            {row ? (row.state === 'human' ? 'Human' : 'AI') : 'Scheduled'}
                          </span>
                          {row?.needsReply && (
                            <span className="inline-flex items-center rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-bold text-sky-700">Needs reply</span>
                          )}
                          {row?.aiQueued && (
                            <span className="inline-flex items-center rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-bold text-amber-700">AI queued</span>
                          )}
                          {row && isBooked(row) ? (
                            <span className="inline-flex items-center rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold uppercase text-emerald-700">Booking</span>
                          ) : row?.category ? (
                            <span className="inline-flex items-center rounded-full bg-secondary px-2 py-0.5 text-[10px] font-bold uppercase text-primary">{row.category}</span>
                          ) : null}
                          {row?.stayStage === 'upcoming' && (
                            <span className="inline-flex items-center rounded-full bg-violet-500/15 px-2 py-0.5 text-[10px] font-bold text-violet-700">
                              Arrives {stayDay(row.stayCheckIn)}
                            </span>
                          )}
                          {row?.stayStage === 'in_house' && (
                            <span className="inline-flex items-center rounded-full bg-violet-500/15 px-2 py-0.5 text-[10px] font-bold text-violet-700">
                              In house · leaves {stayDay(row.stayCheckOut)}
                            </span>
                          )}
                          {(row?.tags ?? []).slice(0, 2).map((t) => (
                            <span key={t} className="inline-flex items-center rounded-full border border-border px-1.5 py-0.5 text-[9px] font-semibold text-muted-foreground">
                              {t}
                            </span>
                          ))}
                        </div>
                      </button>
                    </li>
                  );
                })}
                {rows.length >= listLimit && listLimit < 300 && (
                  <li className="p-3 text-center">
                    <button type="button" onClick={() => setListLimit((n) => Math.min(300, n + 100))} className="rounded-full border border-border px-3 py-1 text-xs font-bold text-primary">
                      Load more conversations
                    </button>
                  </li>
                )}
              </ul>
            </aside>

            {centerPane}
            {filePane}
          </div>
        )}
      </div>
    </section>
  );
}
