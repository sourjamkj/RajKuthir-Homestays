import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { CaretDownIcon, CompassIcon, CopyIcon, HouseIcon, KeyIcon, LifebuoyIcon, MapPinIcon, PhoneIcon, ScrollIcon, WhatsappIcon } from '@/components/icons';
import { LightsSwitch } from '@/components/LightsSwitch';
import { formatRupees } from '@/lib/rates';
import { NEIGHBOURHOOD, asset, phoneHref, type NeighbourhoodPlace } from '@/lib/site';
import { screenZoom } from '@/lib/screen-fit';

/**
 * The guest's stay, as a small app (owner, 22 Dec 2026: "divide it into tabs… make it feel like an
 * app… everything should be visible in a single page without any scroll"). Shown on the deposit
 * link once the deposit is paid, from check-in day until the 11 am check-out. Five tabs, each sized
 * to one phone screen; day and night follow the site's data-daylight like every guest page.
 */
export type Stay = {
  wifiSsid: string;
  wifiPassword: string;
  wifiQrSvg?: string | null;
  arrival: string;
  contacts: { label: string; name: string; phone: string }[];
  hostWhatsappUrl: string;
  checkIn: string;
  checkOut: string;
  mapsUrl: string;
  cafe: { name: string; hours: string; menuUrl: string; orderUrl: string };
  helplines: string;
  houseRules: { title: string; text: string; charge?: string }[];
  houseRulesUrl: string;
  notices: string[];
  caretakerUntil?: string;
};

type Tab = 'home' | 'stay' | 'explore' | 'help' | 'rules';

const TABS: { id: Tab; label: string; Icon: typeof HouseIcon }[] = [
  { id: 'home', label: 'Home', Icon: HouseIcon },
  { id: 'stay', label: 'Stay', Icon: KeyIcon },
  { id: 'explore', label: 'Explore', Icon: CompassIcon },
  { id: 'help', label: 'Help', Icon: LifebuoyIcon },
  { id: 'rules', label: 'Rules', Icon: ScrollIcon },
];

// shortcut: the 2026 mela dates are typed in (as on the Poush Mela page); update them with that page each year.
const MELA = { from: '2026-12-23', to: '2026-12-28' };

/** House rules in the groups guests look for, by the rule titles in stay-pack-rules.ts; anything new falls into "More". */
const RULE_GROUPS: [string, string[]][] = [
  ['Times and guests', ['Check-in / check-out', 'Guest count']],
  ['Smoking, music and parties', ['Smoking, allowed with care', 'Alcohol & parties, enjoy!']],
  ['Pets', ['Pets, warmly welcome']],
  ['Hammock, grass mat and lights', ['Hammock / swing', 'Patio grass mat', 'Decorative lights']],
  ['Sofa, TV and bathroom', ['Sofa & upholstery', 'TV & remotes', 'Bathroom fixtures']],
  ['Power, heaters and heavy appliances', ['All-Outs & electricals', 'Room heater', 'Heavy appliances (16A)']],
  ['Keys and cleanliness', ['Cleanliness', 'Keys & access']],
];

const PLACES = NEIGHBOURHOOD.filter((g) => g.group === 'The Tagore campus' || g.group === 'Close by')
  .flatMap<NeighbourhoodPlace>((g) => g.places)
  .slice(0, 7);

const day = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
const nights = (a: string, b: string) => Math.max(1, Math.round((Date.parse(b) - Date.parse(a)) / 864e5));
const waUrl = (phone: string) => {
  const d = phone.replace(/\D/g, '');
  return `https://wa.me/${d.length === 10 ? `91${d}` : d}`;
};

type View = { firstName: string; reference: string | null; checkIn: string; checkOut: string; amountPaise: number; stay: Stay };

/** Fills the phone's screen even when its browser lays the page out at desktop width. */
function useScreenFit(): CSSProperties {
  const [style, setStyle] = useState<CSSProperties>({});
  useEffect(() => {
    const fit = () => {
      const z = screenZoom(window.innerWidth, window.screen.width);
      setStyle(z === 1 ? {} : { zoom: z, height: `${window.innerHeight / z}px` });
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);
  return style;
}

export function StayApp({ view, token }: { view: View; token: string }) {
  const [tab, setTab] = useState<Tab>('home');
  const fitStyle = useScreenFit();
  const { stay } = view;
  const caretaker = stay.contacts.find((c) => /caretaker/i.test(c.label));
  const host = stay.contacts.find((c) => /owner|host/i.test(c.label));
  const others = stay.contacts.filter((c) => c !== caretaker && c !== host);
  const until = stay.caretakerUntil ?? '6 PM';
  const melaOn = view.checkIn <= MELA.to && view.checkOut >= MELA.from;
  const heavyRule = stay.houseRules.find((r) => /heavy appliances/i.test(r.title));
  // Owner, 22 Dec 2026: "on order food… as of now redirect to cafe managers whatsapp".
  // …and the same for groceries, with the guest's name and the bungalow filled in so the order is easy to mark.
  const orderNote = `Hi, this is ${view.firstName}, staying at Sobuj Potro bungalow, Dopati 148, Bandh Nabagram, Bolpur (Raj Kuthir Homestays${view.reference ? `, booking ${view.reference}` : ''}). I'd like to order: `;
  const orderLink = (c?: { phone: string }) => (c ? `${waUrl(c.phone)}?text=${encodeURIComponent(orderNote)}` : null);
  const cafeContact = stay.contacts.find((c) => /caf[eé]/i.test(c.label));
  const groceryContact = stay.contacts.find((c) => /grocer/i.test(c.label));
  const orderFood = orderLink(cafeContact) ?? stay.cafe.orderUrl;
  const orderGroceries = orderLink(groceryContact);

  return (
    <div className="relative isolate flex h-[100dvh] w-full flex-col overflow-hidden bg-background text-foreground" style={fitStyle} data-testid="text-stay-details">
      {/* Owner, 22 Dec 2026: "a slight gradient background, a blurred picture of our bungalow". */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10">
        <img src={asset('hero-day-v3.jpg')} alt="" className="hero-photo hero-photo--day absolute inset-0 h-full w-full scale-110 object-cover blur-2xl" />
        <img src={asset('hero-night-v3.jpg')} alt="" className="hero-photo hero-photo--night absolute inset-0 h-full w-full scale-110 object-cover blur-2xl" />
        <div className="absolute inset-0 bg-[linear-gradient(180deg,hsl(var(--background)/.72)_0%,hsl(var(--background)/.86)_45%,hsl(var(--background)/.94)_100%)]" />
      </div>
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div key={tab} className="stay-pane mx-auto w-full max-w-[560px]">
          {tab === 'home' && (
            <>
              <header className="relative h-[240px] overflow-hidden text-[#f8f1e4]">
                <img src={asset('hero-day-v3.jpg')} alt="" className="hero-photo hero-photo--day absolute inset-0 h-full w-full object-cover" />
                <img src={asset('hero-night-v3.jpg')} alt="" className="hero-photo hero-photo--night absolute inset-0 h-full w-full object-cover" />
                <div aria-hidden="true" className="absolute inset-0 bg-[linear-gradient(180deg,rgba(8,16,12,.45)_0%,rgba(8,16,12,0)_30%,rgba(8,16,12,.82)_100%)]" />
                <div className="on-dark absolute left-5 right-4 top-3.5 flex items-center justify-between">
                  <span className="font-journal text-[17px]">Raj Kuthir Homestays</span>
                  <LightsSwitch className="border-white/35 bg-black/25 text-[#f8f1e4]" />
                </div>
                <div className="absolute bottom-[18px] left-[22px] right-[22px]">
                  <h1 className="font-journal text-[32px] leading-[1.15]"><span className="font-bangla text-[#f1c98a]" lang="bn">স্বাগতম</span>, {view.firstName}</h1>
                  <p className="mt-1.5 text-sm text-white/85">
                    {day(view.checkIn)} → {day(view.checkOut)} · {nights(view.checkIn, view.checkOut)} {nights(view.checkIn, view.checkOut) === 1 ? 'night' : 'nights'}
                  </p>
                </div>
              </header>
              <div className="space-y-4 p-5">
                <Wifi stay={stay} />
                <div className="grid grid-cols-3 gap-2.5">
                  <Tile label="Check-out" value={`${day(view.checkOut).split(',')[0]}, ${stay.checkOut.toLowerCase().replace(':00', '')}`} onClick={() => setTab('stay')} />
                  <Tile label="Need anything?" value="WhatsApp us" href={stay.hostWhatsappUrl} />
                  <Tile label={stay.cafe.name} value="Order food" href={orderFood} />
                  {orderGroceries ? <Tile label="Shyam Stores" value="Groceries" href={orderGroceries} /> : <Tile label="Help" value="Contacts" onClick={() => setTab('help')} />}
                  {melaOn ? <Tile label="Poush Mela" value={`Till ${day(MELA.to).split(', ')[1]}`} onClick={() => setTab('explore')} /> : <Tile label="Explore" value="Nearby" onClick={() => setTab('explore')} />}
                  <Tile label="House rules" value="Read" onClick={() => setTab('rules')} />
                </div>
                <p className="flex gap-3 px-0.5 text-sm text-muted-foreground">
                  <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-forest font-journal text-footer-ink">S</span>
                  <span>
                    <span className="font-journal text-base italic text-foreground">“The house is yours. {caretaker?.name || 'Our caretaker'} is close by until {until}, and I'm one message away.”</span>
                    <br />Sourja, your host
                  </span>
                </p>
              </div>
            </>
          )}

          {tab === 'stay' && (
            <Pane title="Your stay">
              <div className="grid grid-cols-2 gap-3">
                <Time label="Check-in" time={stay.checkIn} date={day(view.checkIn)} />
                <Time label="Check-out" time={stay.checkOut} date={day(view.checkOut)} />
              </div>
              <a href={stay.mapsUrl} target="_blank" rel="noreferrer" className="stay-btn border border-border">
                <MapPinIcon /> Directions to the villa
              </a>
              {stay.arrival && <p className="whitespace-pre-line text-sm text-muted-foreground">{stay.arrival}</p>}
              <div className="flex items-center gap-3 rounded-2xl bg-card p-4">
                <div className="flex-1">
                  <p className="font-semibold">Room heater</p>
                  <p className="text-[13px] text-muted-foreground">₹400 a day. We'll send a payment link.</p>
                </div>
                <a href={stay.hostWhatsappUrl} target="_blank" rel="noreferrer" className="stay-btn bg-primary text-primary-foreground">Ask</a>
              </div>
              {heavyRule && <ApplianceNotice rule={heavyRule} compact />}
              <section className="rounded-[20px] bg-forest p-5 text-footer-ink" aria-labelledby="leave">
                <h2 id="leave" className="font-journal text-[21px]">Before you leave at {stay.checkOut.toLowerCase().replace(':00', '')}</h2>
                <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm">
                  <li>Switch off the All-Outs, fans, lights and AC.</li>
                  <li>Leave the patio, kitchen and common areas reasonably clean.</li>
                  <li>Call {caretaker?.name || 'the caretaker'} to check the villa with you and take the keys.</li>
                  <li>Your {formatRupees(view.amountPaise)} comes back after that check: 2 to 3 hours by UPI, or 5 to 7 business days by card or online payment.</li>
                </ol>
              </section>
            </Pane>
          )}

          {tab === 'explore' && (
            <Pane title="Explore">
              {melaOn && (
                <div className="rounded-2xl border border-terracotta p-4">
                  <p className="flex items-baseline justify-between">
                    <span className="font-journal text-[19px]">Poush Mela is on</span>
                    <span className="font-bangla text-terracotta" lang="bn">পৌষ মেলা</span>
                  </p>
                  <p className="mb-2 text-[13px] text-muted-foreground">23 to 28 Dec, Purbapalli field, about 6 km</p>
                  <ul className="list-disc space-y-0.5 pl-[18px] text-[13px]">
                    <li>Opens with the Upasana at Chhatimtala, 7:30 am on 23 Dec.</li>
                    <li>Green mela: carry a cloth bag, no plastic.</li>
                    <li>Roads are slow this week, so leave early.</li>
                  </ul>
                </div>
              )}
              <div>
                <p className="mb-1 text-[13px] text-muted-foreground">By road from our door. A toto will take you and wait.</p>
                {PLACES.map((p) => (
                  <div key={p.title} className="flex gap-3 border-t border-border py-[9px]">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold">{p.title}</p>
                      <p className="text-[13px] text-muted-foreground">{p.note}</p>
                    </div>
                    <p className="shrink-0 font-journal text-[17px] text-terracotta">{p.distance.replace('~', '')}</p>
                  </div>
                ))}
              </div>
            </Pane>
          )}

          {tab === 'help' && (
            <Pane title="Help">
              <a href="tel:112" className="flex items-center justify-between rounded-[20px] bg-forest px-5 py-4 text-footer-ink" data-testid="link-emergency">
                <span>
                  <span className="block text-[13px] opacity-80">Emergency, tap to call</span>
                  <span className="font-journal text-[40px] leading-[1.1]">112</span>
                </span>
                <span className="max-w-[150px] whitespace-pre-line text-right text-xs opacity-80">{stay.helplines.replace(/^All emergencies 112 · /, '').split(' · ').join('\n')}</span>
              </a>
              {host && <Person name={host.name || 'Your host'} role="Your host" phone={host.phone} wa={stay.hostWhatsappUrl} />}
              {caretaker && <Person name={caretaker.name || 'Caretaker'} role={`Caretaker, until ${until}`} phone={caretaker.phone} wa={waUrl(caretaker.phone)} />}
              <p className="-mt-1 text-[13px] text-muted-foreground">After {until}, please message your host.</p>
              <div>
                {others.map((c) => (
                  <a key={`${c.label}-${c.phone}`} href={c === cafeContact || c === groceryContact ? orderLink(c)! : phoneHref(c.phone)} className="flex items-center gap-3 border-t border-border py-2">
                    <span className="flex-1">
                      <span className="block font-semibold">{c.label.replace(/\s*\(.*\)$/, '')}</span>
                      <span className="block text-[13px] text-muted-foreground">{[c.name, c.label.match(/\((.*)\)$/)?.[1]].filter(Boolean).join(', ')}</span>
                    </span>
                    <span className="font-mono text-[13px] text-terracotta">{c === cafeContact || c === groceryContact ? 'Order' : 'Call'}</span>
                  </a>
                ))}
              </div>
            </Pane>
          )}

          {tab === 'rules' && <Rules stay={stay} />}
        </div>
      </main>

      <Sos
        token={token}
        people={[
          host && { label: 'Your host', name: host.name || 'Host', phone: host.phone },
          caretaker && { label: `Caretaker, until ${until}`, name: caretaker.name || 'Caretaker', phone: caretaker.phone },
          ...others.filter((c) => /electric|plumb/i.test(c.label)).map((c) => ({ label: c.label.replace(/\s*\(.*\)$/, ''), name: c.name, phone: c.phone })),
        ].filter((p): p is { label: string; name: string; phone: string } => Boolean(p))}
      />
      <nav aria-label="Your stay" className="w-full shrink-0 border-t border-border bg-card/95 px-1.5 pb-[max(14px,env(safe-area-inset-bottom))] pt-1.5 backdrop-blur">
        <div className="mx-auto grid max-w-[560px] grid-cols-5">
        {TABS.map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            aria-current={tab === id ? 'page' : undefined}
            className={`flex min-h-[56px] flex-col items-center justify-center gap-0.5 text-xs font-semibold ${tab === id ? 'text-terracotta' : 'text-muted-foreground'}`}
            data-testid={`tab-${id}`}
          >
            <Icon size="md" weight={tab === id ? 'fill' : 'light'} />
            {label}
          </button>
        ))}
        </div>
      </nav>
    </div>
  );
}

function Pane({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-4 px-5 py-5">
      <h1 className="font-journal text-[28px] leading-[1.15]">{title}</h1>
      {children}
    </div>
  );
}

function Wifi({ stay }: { stay: Stay }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(stay.wifiPassword);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch { /* the password is on screen to type */ }
  };
  return (
    <section aria-labelledby="wifi" className="flex items-center gap-4 rounded-[20px] bg-forest p-5 text-footer-ink" data-testid="text-stay-wifi">
      <div className="min-w-0 flex-1">
        <h2 id="wifi" className="text-[13px] font-semibold opacity-80">Wi-Fi</h2>
        <p className="font-mono text-[21px]">{stay.wifiSsid}</p>
        {stay.wifiPassword ? (
          <>
            <p className="mb-3 break-all font-mono text-[15px] opacity-80">{stay.wifiPassword}</p>
            <button type="button" onClick={() => void copy()} className="stay-btn w-full bg-footer-ink text-forest">
              <CopyIcon /> {copied ? 'Copied' : 'Copy password'}
            </button>
          </>
        ) : (
          // The host is alerted when this shows (routes/deposit.ts); this gets the guest an answer without hunting for anyone.
          <a href={`${stay.hostWhatsappUrl}?text=${encodeURIComponent('Hi, please send me the Wi-Fi password for Sobuj Potro.')}`} target="_blank" rel="noreferrer" className="stay-btn mt-3 w-full bg-footer-ink text-forest" data-testid="link-wifi-host">
            <WhatsappIcon /> Get the password on WhatsApp
          </a>
        )}
      </div>
      {stay.wifiQrSvg && (
        <div className="w-[120px] shrink-0">
          <div className="h-[120px] w-[120px] rounded-xl bg-white p-1.5" role="img" aria-label="Scan to join the Wi-Fi" dangerouslySetInnerHTML={{ __html: stay.wifiQrSvg }} />
          <p className="mt-1.5 text-center text-xs opacity-80">Scan with another phone to join</p>
        </div>
      )}
    </section>
  );
}

function Tile({ label, value, href, onClick }: { label: string; value: string; href?: string; onClick?: () => void }) {
  const cls = 'flex min-h-[80px] flex-col justify-between rounded-2xl bg-card px-3 py-3 text-left';
  const inner = (
    <>
      <span className="text-xs leading-tight text-muted-foreground">{label}</span>
      <span className="font-journal text-[17px] leading-[1.15]">{value}</span>
    </>
  );
  return href ? <a href={href} target="_blank" rel="noreferrer" className={cls}>{inner}</a> : <button type="button" onClick={onClick} className={cls}>{inner}</button>;
}

function Time({ label, time, date }: { label: string; time: string; date: string }) {
  return (
    <div className="rounded-2xl bg-card p-4">
      <p className="text-[13px] text-muted-foreground">{label}</p>
      <p className="mt-1 font-journal text-2xl">{time.toLowerCase().replace(':00', '').replace('12 pm', '12 noon')}</p>
      <p className="text-[13px] text-muted-foreground">{date}</p>
    </div>
  );
}

function Person({ name, role, phone, wa }: { name: string; role: string; phone: string; wa: string }) {
  return (
    <div className="flex items-center gap-2.5 rounded-2xl bg-card py-3 pl-4 pr-3">
      <div className="flex-1">
        <p className="font-semibold">{name}</p>
        <p className="text-[13px] text-muted-foreground">{role}</p>
      </div>
      <a href={wa} target="_blank" rel="noreferrer" className="stay-btn bg-primary text-primary-foreground"><WhatsappIcon /> WhatsApp</a>
      <a href={phoneHref(phone)} aria-label={`Call ${name}`} className="stay-btn w-11 border border-border px-0"><PhoneIcon /></a>
    </div>
  );
}

function Rules({ stay }: { stay: Stay }) {
  const [open, setOpen] = useState(-1);
  const heavy = stay.houseRules.find((r) => /heavy appliances/i.test(r.title));
  const used = new Set(RULE_GROUPS.flatMap(([, t]) => t));
  const groups = [
    ...RULE_GROUPS.map(([name, titles]) => [name, stay.houseRules.filter((r) => titles.includes(r.title))] as const),
    ['More', stay.houseRules.filter((r) => !used.has(r.title))] as const,
  ].filter(([, rules]) => rules.length);
  return (
    <div className="px-5 py-5">
      <h1 className="font-journal text-[28px] leading-[1.15]">House rules</h1>
      <p className="mb-3 mt-0.5 text-sm text-muted-foreground">Charges come from the deposit, at these rates.</p>
      {heavy && <ApplianceNotice rule={heavy} />}
      {groups.map(([name, rules], i) => (
        <div key={name} className="border-t border-border">
          <button type="button" onClick={() => setOpen(open === i ? -1 : i)} aria-expanded={open === i} className="flex min-h-11 w-full items-center justify-between text-left text-[15px] font-semibold">
            {name}
            <CaretDownIcon className={`transition-transform duration-200 ${open === i ? 'rotate-180' : ''}`} />
          </button>
          {open === i && (
            <div className="space-y-3 pb-3.5">
              {rules.map((r) => (
                <div key={r.title}>
                  <p className="text-sm font-semibold">{r.title}</p>
                  <p className="text-[13px] text-muted-foreground">{r.text}</p>
                  {r.charge && <p className="mt-0.5 text-[13px] font-semibold text-amber">{r.charge}</p>}
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
      <p className="border-t border-border pt-3 text-[13px] text-muted-foreground">
        {stay.notices.find((n) => /neighbour/i.test(n)) ?? ''}{' '}
        <a href={stay.houseRulesUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2">All rules</a>
      </p>
    </div>
  );
}

/** The owner's heavy-appliance rule as a notice guests can't miss (owner, 22 Dec 2026: "I didn't see any notice"). */
function ApplianceNotice({ rule, compact = false }: { rule: { text: string; charge?: string }; compact?: boolean }) {
  return (
    <div role="note" className={`rounded-2xl border border-amber/60 bg-amber/10 ${compact ? 'px-4 py-3' : 'mb-3 p-4'}`} data-testid="text-appliance-notice">
      <p className="text-sm font-semibold text-amber">Heavy appliances: one at a time, please</p>
      {compact ? (
        <p className="text-[13px] text-muted-foreground">Geysers, induction, microwave, fridge, AC and heaters. Misuse can damage the wiring and is charged from the deposit.</p>
      ) : (
        <p className="mt-0.5 text-[13px] text-muted-foreground">{rule.text} {rule.charge ? `${rule.charge}.` : ''}</p>
      )}
    </div>
  );
}

/**
 * Owner, 22 Dec 2026: "an SOS floating button which on clicking expands to give the emergency
 * contacts" and "SOS on clicking will alert me always". A press alerts the host at once
 * (POST /api/deposit/sos) and opens the numbers to call.
 */
function Sos({ token, people }: { token: string; people: { label: string; name: string; phone: string }[] }) {
  const [open, setOpen] = useState(false);
  const [alerted, setAlerted] = useState<'sending' | 'sent' | 'failed' | null>(null);
  const press = async () => {
    setOpen(true);
    setAlerted('sending');
    try {
      const res = await fetch('/api/deposit/sos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
      setAlerted(res.ok ? 'sent' : 'failed');
    } catch {
      setAlerted('failed');
    }
  };
  return (
    <>
      <button
        type="button"
        onClick={() => void press()}
        aria-haspopup="dialog"
        className="absolute bottom-[92px] right-4 z-20 flex h-14 w-14 items-center justify-center rounded-full bg-[#c0392b] text-sm font-bold tracking-wide text-white shadow-[0_10px_30px_rgba(192,57,43,.45)]"
        data-testid="button-sos"
      >
        SOS
      </button>
      {open && (
        <div role="dialog" aria-modal="true" aria-labelledby="sos-title" className="absolute inset-0 z-30 flex items-end bg-black/45" onClick={() => setOpen(false)}>
          <div className="mx-auto w-full max-w-[560px] rounded-t-[24px] bg-card p-5 pb-[max(20px,env(safe-area-inset-bottom))]" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h2 id="sos-title" className="font-journal text-2xl">Emergency help</h2>
              <button type="button" onClick={() => setOpen(false)} className="stay-btn border border-border">Close</button>
            </div>
            <p className="mt-1 text-sm text-muted-foreground" role="status">
              {alerted === 'sent' ? 'Your host has been alerted and will call you.' : alerted === 'failed' ? "We couldn't alert your host. Please call below." : 'Alerting your host…'}
            </p>
            <a href="tel:112" className="mt-4 flex items-center justify-between rounded-2xl bg-[#c0392b] px-5 py-3 text-white">
              <span className="font-semibold">All emergencies</span>
              <span className="font-journal text-3xl">112</span>
            </a>
            <div className="mt-2">
              {people.map((p) => (
                <a key={`${p.label}-${p.phone}`} href={phoneHref(p.phone)} className="flex min-h-[52px] items-center gap-3 border-b border-border py-2">
                  <span className="flex-1">
                    <span className="block font-semibold">{p.name || p.label}</span>
                    <span className="block text-[13px] text-muted-foreground">{p.name ? p.label : p.phone}</span>
                  </span>
                  <span className="stay-btn bg-primary text-primary-foreground"><PhoneIcon /> Call</span>
                </a>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
