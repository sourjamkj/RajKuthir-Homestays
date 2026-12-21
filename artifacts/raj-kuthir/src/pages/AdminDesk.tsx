import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation } from 'wouter';
import { ArrowLeft, Loader2, Moon, Phone, RefreshCw, Search, Sun } from 'lucide-react';
import { getDesk, type DeskFilter, type DeskPerson, type DeskTone } from '@workspace/admin-client';

import { useAdminSession } from '@/lib/admin-api';
import { AdminWhatsAppInbox } from '@/components/AdminWhatsAppInbox';
import { AdminInstagramInbox } from '@/components/AdminInstagramInbox';
import { NeedsYou } from '@/components/NeedsYou';

const DESK_KEY = ['admin-desk'];
const THEME_KEY = 'rk-desk-theme';

const FILTERS: { id: DeskFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'needs_you', label: 'Needs you' },
  { id: 'enquiries', label: 'Enquiries' },
  { id: 'quoted', label: 'Quoted' },
  { id: 'arriving', label: 'Arriving' },
  { id: 'staying', label: 'Staying' },
  { id: 'past', label: 'Past' },
];

const GROUPS: { id: DeskPerson['group']; label: string }[] = [
  { id: 'now', label: 'Needs you now' },
  { id: 'week', label: 'Earlier this week' },
  { id: 'older', label: 'Older' },
];

const STAGE_LABEL: Record<DeskPerson['stage'], string> = {
  enquiry: 'Enquiry',
  quoted: 'Quoted',
  arriving: 'Booked',
  staying: 'Staying now',
  past: 'Past guest',
  collab: 'Creator',
  other: 'Contact',
};

// Soft, readable backgrounds for initials; ink stays dark on all of them, in light and dark mode.
const AVATAR = ['#c9e4de', '#f2d7c9', '#d6e0f5', '#efe0f3', '#f5ecc8', '#d9ecd2'];

function initials(name: string): string {
  const parts = name.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase();
}

function avatarColour(key: string): string {
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR[h % AVATAR.length]!;
}

function Avatar({ name, colourKey, size }: { name: string; colourKey: string; size: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-grid flex-none place-items-center rounded-full font-bold text-[#24313a]"
      style={{ width: size, height: size, background: avatarColour(colourKey), fontSize: Math.round(size * 0.36) }}
    >
      {initials(name)}
    </span>
  );
}

function toneClass(tone: DeskTone): string {
  return tone === 'bad' ? 'text-[var(--desk-bad-ink)]' : tone === 'warn' ? 'text-[var(--desk-warn-ink)]' : 'text-muted-foreground';
}

/** "11:42", "Sat" or "12 Dec": short enough for a list row. */
function when(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  const opts = { timeZone: 'Asia/Kolkata' } as const;
  const day = (x: Date) => x.toLocaleDateString('en-CA', opts);
  if (day(d) === day(now)) return d.toLocaleTimeString('en-IN', { ...opts, hour: 'numeric', minute: '2-digit' });
  if (now.getTime() - d.getTime() < 6 * 86_400_000) return d.toLocaleDateString('en-IN', { ...opts, weekday: 'short' });
  return d.toLocaleDateString('en-IN', { ...opts, day: 'numeric', month: 'short' });
}

function movementDay(day: string): string {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  if (day === today) return 'Today';
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', timeZone: 'UTC' });
}

function matches(person: DeskPerson, filter: DeskFilter, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q) {
    const hay = `${person.name} ${person.phone ?? ''} ${person.igHandle ?? ''}`.toLowerCase();
    const digits = q.replace(/\D/g, '');
    if (!hay.includes(q) && !(digits.length >= 4 && (person.phone ?? '').includes(digits))) return false;
  }
  switch (filter) {
    case 'needs_you':
      return person.group === 'now';
    case 'enquiries':
      return person.stage === 'enquiry';
    case 'quoted':
      return person.stage === 'quoted';
    case 'arriving':
      return person.stage === 'arriving';
    case 'staying':
      return person.stage === 'staying';
    case 'past':
      return person.stage === 'past';
    default:
      return true;
  }
}

function useDeskTheme(): ['light' | 'dark', () => void] {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(THEME_KEY) : null;
    if (saved === 'light' || saved === 'dark') return saved;
    return typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  });
  const toggle = () =>
    setTheme((t) => {
      const next = t === 'dark' ? 'light' : 'dark';
      localStorage.setItem(THEME_KEY, next);
      return next;
    });
  return [theme, toggle];
}

/**
 * The Front desk: one list of every guest, whichever way they reached us, and one record per guest.
 * It sits beside the Guests, WhatsApp and Instagram pages, which stay as they are until Sourja says to switch.
 */
export default function AdminDesk() {
  const [, navigate] = useLocation();
  const session = useAdminSession();
  const signedIn = session.data?.signedIn === true;
  const [theme, toggleTheme] = useDeskTheme();

  useEffect(() => {
    if (session.isSuccess && !signedIn) navigate('/admin/login', { replace: true });
  }, [session.isSuccess, signedIn, navigate]);

  if (session.isLoading || (session.isSuccess && !signedIn)) {
    return (
      <div className="desk grid min-h-[100dvh] place-items-center" data-theme={theme}>
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="desk min-h-[100dvh]" data-theme={theme}>
      <Desk enabled={signedIn} theme={theme} onToggleTheme={toggleTheme} />
    </div>
  );
}

function Desk({ enabled, theme, onToggleTheme }: { enabled: boolean; theme: 'light' | 'dark'; onToggleTheme: () => void }) {
  const desk = useQuery({ queryKey: DESK_KEY, queryFn: getDesk, enabled, refetchInterval: 30_000, retry: false });
  const [filter, setFilter] = useState<DeskFilter>('all');
  const [query, setQuery] = useState('');
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [showAllNeeds, setShowAllNeeds] = useState(false);

  const people = desk.data?.people ?? [];
  const visible = useMemo(() => people.filter((p) => matches(p, filter, query)), [people, filter, query]);
  const open = people.find((p) => p.key === openKey) ?? null;
  const knownPhones = useMemo(() => new Set(people.map((p) => p.phone).filter((p): p is string => Boolean(p))), [people]);

  // On a wide screen a record is always open; on a phone the list comes first.
  useEffect(() => {
    if (!openKey && visible.length && typeof matchMedia !== 'undefined' && matchMedia('(min-width: 1024px)').matches) setOpenKey(visible[0]!.key);
  }, [openKey, visible]);

  const openByPhone = (phone: string) => {
    const digits = phone.replace(/\D/g, '').slice(-10);
    const person = people.find((p) => p.phone?.endsWith(digits));
    if (person) {
      setQuery('');
      setFilter('all');
      setOpenKey(person.key);
    }
  };

  return (
    <>
      <header className="flex flex-wrap items-center gap-x-5 gap-y-3 border-b border-border bg-card px-5 py-3 md:px-7">
        <Link href="/admin" className="text-xs font-bold text-muted-foreground hover:text-foreground">Console</Link>
        <h1 className="text-[19px] font-extrabold">Front desk</h1>
        <nav aria-label="Classic pages" className="flex flex-wrap gap-1 text-[13px] font-semibold">
          <span className="rounded-lg bg-secondary px-3 py-1.5 text-secondary-foreground" aria-current="page">Guests</span>
          <Link href="/admin/guests" className="rounded-lg px-3 py-1.5 text-muted-foreground hover:bg-secondary">Classic guests page</Link>
          <Link href="/admin/whatsapp" className="rounded-lg px-3 py-1.5 text-muted-foreground hover:bg-secondary">WhatsApp page</Link>
          <Link href="/admin/instagram" className="rounded-lg px-3 py-1.5 text-muted-foreground hover:bg-secondary">Instagram page</Link>
        </nav>
        <label className="relative ml-auto w-full max-w-[300px] md:w-[280px]">
          <span className="sr-only">Find a guest</span>
          <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Find a guest by name or number"
            className="w-full rounded-xl border border-border bg-background py-2 pl-9 pr-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </label>
        <button
          type="button"
          onClick={() => void desk.refetch()}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-xl border border-border px-3 text-xs font-bold"
          disabled={desk.isFetching}
        >
          <RefreshCw size={14} className={desk.isFetching ? 'animate-spin' : ''} />
          Refresh
        </button>
        <button
          type="button"
          onClick={onToggleTheme}
          aria-pressed={theme === 'dark'}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-xl border border-border px-3 text-xs font-bold"
        >
          {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
          {theme === 'dark' ? 'Light' : 'Dark'}
        </button>
      </header>

      {desk.isError && (
        <p role="alert" className="mx-5 mt-4 rounded-xl bg-[var(--desk-warn-bg)] p-3 text-sm md:mx-7">
          The guest list didn't load: {desk.error instanceof Error ? desk.error.message : 'unknown error'}. The classic pages above still work.
        </p>
      )}

      {(desk.data?.movements.length ?? 0) > 0 && (
        <section aria-label="Coming and going" className="px-5 pt-4 md:px-7">
          <h2 className="mb-2 text-[15px] font-bold">Coming and going</h2>
          <ul className="flex gap-2.5 overflow-x-auto pb-1">
            {desk.data!.movements.map((m) => (
              <li key={`${m.personKey}-${m.kind}`} className="min-w-[210px] flex-1">
                <button
                  type="button"
                  onClick={() => setOpenKey(m.personKey)}
                  className="flex w-full items-center gap-2.5 rounded-2xl border border-border bg-card px-3.5 py-3 text-left transition-[transform,box-shadow] duration-150 hover:-translate-y-px hover:shadow-[0_4px_14px_rgba(0,0,0,.08)] motion-reduce:transition-none motion-reduce:hover:translate-y-0"
                >
                  <Avatar name={m.name} colourKey={m.personKey} size={36} />
                  <span className="min-w-0">
                    <span className="block text-xs font-bold text-muted-foreground">
                      {movementDay(m.day)} · {m.kind === 'arriving' ? 'Arriving' : m.kind === 'leaving' ? 'Leaving' : 'Staying'}
                    </span>
                    <strong className="block truncate">{m.name}</strong>
                    <span className={'block truncate text-[13px] ' + toneClass(m.tone)}>{m.note}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="grid gap-4 px-5 pb-8 pt-4 md:px-7 lg:grid-cols-[340px_minmax(0,1fr)]">
        <aside aria-label="Guests" className={(open ? 'hidden lg:block' : 'block') + ' min-w-0'}>
          <div className="rounded-2xl border border-border bg-card p-1.5">
            <div className="flex flex-wrap gap-1 p-1.5" role="group" aria-label="Show">
              {FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  aria-pressed={filter === f.id}
                  onClick={() => setFilter(f.id)}
                  className={'rounded-lg px-2.5 py-1 text-[13px] font-semibold ' + (filter === f.id ? 'bg-secondary text-secondary-foreground' : 'text-muted-foreground hover:bg-secondary/60')}
                >
                  {f.label}
                  {desk.data && f.id !== 'all' ? <span className="ml-1 font-mono text-[11px]">{desk.data.counts[f.id]}</span> : null}
                </button>
              ))}
            </div>

            <div className="px-1.5 pb-1">
              <button
                type="button"
                aria-expanded={showAllNeeds}
                onClick={() => setShowAllNeeds((v) => !v)}
                className="w-full rounded-lg px-2 py-1.5 text-left text-[13px] font-bold text-primary hover:bg-secondary/60"
              >
                {showAllNeeds ? 'Hide' : 'Show'} the full Needs you list
                {desk.data?.loose.length ? ` (${desk.data.loose.length} not linked to a guest)` : ''}
              </button>
              {showAllNeeds && (
                <div className="mt-1">
                  <NeedsYou enabled={enabled} knownPhones={knownPhones} onOpen={openByPhone} />
                </div>
              )}
            </div>

            {desk.isLoading && <p className="p-4 text-sm text-muted-foreground">Loading guests…</p>}
            {desk.data && visible.length === 0 && (
              <p className="p-4 text-sm text-muted-foreground">{query ? 'No guest matches that search.' : 'Nobody here right now.'}</p>
            )}
            {GROUPS.map((g) => {
              const rows = visible.filter((p) => p.group === g.id);
              if (!rows.length) return null;
              return (
                <div key={g.id}>
                  <h3 className="mx-2 mb-1.5 mt-3.5 text-[13px] font-bold text-muted-foreground">{g.label}</h3>
                  <ul>
                    {rows.slice(0, g.id === 'older' ? 150 : undefined).map((p) => (
                      <li key={p.key}>
                        <button
                          type="button"
                          aria-current={openKey === p.key ? 'true' : undefined}
                          onClick={() => setOpenKey(p.key)}
                          className={
                            'flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors duration-200 ' +
                            (openKey === p.key ? 'bg-secondary' : 'hover:bg-secondary/60')
                          }
                        >
                          <Avatar name={p.name} colourKey={p.key} size={34} />
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center justify-between gap-2">
                              <strong className={'truncate ' + (p.waiting ? 'font-extrabold' : 'font-semibold')}>{p.name}</strong>
                              <span className="flex flex-none items-center gap-1.5">
                                {p.waiting && <span className="h-2 w-2 rounded-full bg-primary" aria-label="Waiting for your reply" />}
                                <span className="text-xs text-muted-foreground">{when(p.at)}</span>
                              </span>
                            </span>
                            <span className={'block truncate text-[13px] ' + toneClass(p.tone)}>{p.line}</span>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        </aside>

        <section aria-label={open ? open.name : 'Guest record'} className={(open ? 'block' : 'hidden lg:block') + ' min-w-0'}>
          {open ? (
            <Record key={open.key} person={open} enabled={enabled} onBack={() => setOpenKey(null)} />
          ) : (
            <div className="grid min-h-[420px] place-items-center rounded-2xl border border-border bg-card p-8 text-sm text-muted-foreground">
              Pick a guest on the left.
            </div>
          )}
        </section>
      </div>
    </>
  );
}

type RecordTab = 'conversation' | 'file';

function Record({ person, enabled, onBack }: { person: DeskPerson; enabled: boolean; onBack: () => void }) {
  const [tab, setTab] = useState<RecordTab>('conversation');
  const [channel, setChannel] = useState<'whatsapp' | 'instagram'>(person.phone ? 'whatsapp' : 'instagram');
  const first = person.needs[0];
  const facts = [STAGE_LABEL[person.stage], person.channels.join(', '), person.phone ? `+${person.phone}` : person.igHandle ? `@${person.igHandle}` : null]
    .filter(Boolean)
    .join(' · ');

  return (
    <article className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="flex flex-wrap items-center gap-3.5 border-b border-border px-5 py-4">
        <button type="button" onClick={onBack} className="rounded-lg p-1.5 text-muted-foreground hover:bg-secondary lg:hidden" aria-label="Back to the list">
          <ArrowLeft size={18} />
        </button>
        <Avatar name={person.name} colourKey={person.key} size={52} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[22px] font-extrabold">{person.name}</h2>
          <p className="text-sm text-muted-foreground">{facts}</p>
        </div>
        {person.phone && (
          <a href={`tel:+${person.phone}`} className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-border px-4 text-sm font-semibold">
            <Phone size={15} /> Call
          </a>
        )}
      </div>

      {(first || person.waiting) && (
        <div className={'mx-5 mt-4 rounded-xl px-4 py-3 text-[15px] ' + (first ? 'bg-[var(--desk-warn-bg)]' : 'bg-secondary')}>
          {first ? (
            <>
              <strong className={toneClass(first.kind === 'failed_message' ? 'bad' : 'warn')}>{first.title}.</strong> {first.detail ?? ''}
              {person.needs.length > 1 && <span className="text-muted-foreground"> And {person.needs.length - 1} more below.</span>}
            </>
          ) : (
            <>
              <strong>{person.name.split(' ')[0]} is waiting for your reply.</strong> {person.line}
            </>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-6 px-5 pt-2" role="tablist" aria-label="Guest record">
        {(
          [
            ['conversation', 'Conversation'],
            ['file', 'Stay, money and notes'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={'border-b-2 py-2.5 font-semibold ' + (tab === id ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground')}
          >
            {label}
          </button>
        ))}
        {tab === 'conversation' && person.phone && person.igsid && (
          <div className="ml-auto flex gap-1 text-[13px]" role="group" aria-label="Channel">
            {(['whatsapp', 'instagram'] as const).map((c) => (
              <button
                key={c}
                type="button"
                aria-pressed={channel === c}
                onClick={() => setChannel(c)}
                className={'rounded-lg px-2.5 py-1 font-semibold ' + (channel === c ? 'bg-secondary' : 'text-muted-foreground')}
              >
                {c === 'whatsapp' ? 'WhatsApp' : 'Instagram'}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="border-t border-border bg-background">
        {tab === 'conversation' ? (
          channel === 'whatsapp' && person.phone ? (
            <AdminWhatsAppInbox key={person.phone} enabled={enabled} phone={person.phone} />
          ) : person.igsid ? (
            <AdminInstagramInbox key={person.igsid} enabled={enabled} igsid={person.igsid} />
          ) : (
            <p className="p-6 text-sm text-muted-foreground">No number or Instagram account for this guest yet.</p>
          )
        ) : person.phone ? (
          <AdminWhatsAppInbox key={`${person.phone}-file`} enabled={enabled} phone={person.phone} pane="file" />
        ) : (
          <p className="p-6 text-sm text-muted-foreground">
            The guest file needs a phone number. For bookings and enquiries without one, use the <Link href="/admin/guests" className="font-semibold text-primary underline">classic guests page</Link>.
          </p>
        )}
      </div>
    </article>
  );
}
