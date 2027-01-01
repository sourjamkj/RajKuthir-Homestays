import { useState, type ReactNode } from 'react';
import { CollabPosts, type Collab } from '@/components/CollabPosts';
import { GuestShell, Lead, Sheet } from '@/components/GuestShell';
import { BasketIcon, CaretDownIcon, CompassIcon, CopyIcon, FoodIcon, HouseIcon, KeyIcon, LifebuoyIcon, MapPinIcon, PhoneIcon, ScrollIcon, WhatsappIcon } from '@/components/icons';
import { copyText } from '@/lib/copy-text';
import { formatRupees } from '@/lib/rates';
import { NEIGHBOURHOOD, phoneHref, placeMapsUrl, type NeighbourhoodPlace } from '@/lib/site';
import { MELA, clock, melaOn, nearest, shortDay, todayInIndia, weekDay } from '@/lib/stay-view';

/**
 * The guest's stay, as a small app (owner, 22 Dec 2026: "divide it into tabs… make it feel like an
 * app… everything should be visible in a single page without any scroll"). Shown on the deposit
 * link once the deposit is paid, from check-in day until the 11 am check-out. Five tabs, each led by
 * one big thing; the look is GuestShell + guest-portal.css. Every value comes from the server's stay
 * pack, and anything missing there falls back to the host's WhatsApp.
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

/** Everything but the stations and airports, nearest outings first. */
const EXPLORE = ['Close by', 'The Tagore campus', 'Where to eat', 'Worth the drive']
  .flatMap((name) => NEIGHBOURHOOD.filter((g) => g.group === name))
  .map((g) => ({ group: g.group, places: [...g.places] as NeighbourhoodPlace[] }));

const waUrl = (phone: string) => {
  const d = phone.replace(/\D/g, '');
  return `https://wa.me/${d.length === 10 ? `91${d}` : d}`;
};

/** The host's WhatsApp with the question already typed. */
const askHost = (stay: Stay, text: string) => `${stay.hostWhatsappUrl}?text=${encodeURIComponent(text)}`;
/** "Electrician (power issues)" as "Electrician". */
const plain = (label: string) => label.replace(/\s*\(.*\)$/, '');

type Contact = Stay['contacts'][number];
type View = { firstName: string; reference: string | null; checkIn: string; checkOut: string; amountPaise: number; stay: Stay; collab?: Collab | null };

export function StayApp({ view, token }: { view: View; token: string }) {
  const [tab, setTab] = useState<Tab>('home');
  const { stay } = view;
  const host: Contact = stay.contacts.find((c) => /owner|host/i.test(c.label)) ?? { label: 'Host', name: 'Your host', phone: `+${stay.hostWhatsappUrl.replace(/\D/g, '')}` };
  const caretaker = stay.contacts.find((c) => /caretaker/i.test(c.label));
  const others = stay.contacts.filter((c) => c !== caretaker && c !== host);
  const cafe = stay.contacts.find((c) => /caf[eé]/i.test(c.label));
  const grocer = stay.contacts.find((c) => /grocer/i.test(c.label));
  const until = (stay.caretakerUntil ?? '6 PM').toLowerCase();
  // Owner, 22 Dec 2026: "on order food… as of now redirect to cafe managers whatsapp".
  // …and the same for groceries, with the guest's name and the bungalow filled in so the order is easy to mark.
  const orderNote = `Hi, this is ${view.firstName}, staying at Sobuj Potro bungalow, Dopati 148, Bandh Nabagram, Bolpur (Raj Kuthir Homestays${view.reference ? `, booking ${view.reference}` : ''}). I'd like to order: `;
  const orderLink = (c: Contact) => `${waUrl(c.phone)}?text=${encodeURIComponent(orderNote)}`;
  const rule = (title: RegExp) => stay.houseRules.find((r) => title.test(r.title));
  const heavy = rule(/heavy appliances/i);
  const heater = rule(/room heater/i);
  const mela = melaOn(view, todayInIndia());
  const near = nearest(EXPLORE[0].places);

  return (
    <GuestShell
      pane={tab}
      testId="text-stay-details"
      dock={
        <div className="gp-dock">
          <nav aria-label="Your stay" className="gp-glass">
            {TABS.map(({ id, label, Icon }) => (
              <button key={id} type="button" onClick={() => setTab(id)} aria-current={tab === id ? 'page' : undefined} data-testid={`tab-${id}`}>
                <Icon size="md" weight={tab === id ? 'fill' : 'light'} />
                {label}
              </button>
            ))}
          </nav>
          <Sos token={token} people={[host, ...(caretaker ? [caretaker] : []), ...others.filter((c) => /electric|plumb/i.test(c.label))]} caretaker={caretaker} until={until} />
        </div>
      }
    >
      {tab === 'home' && (
        <>
          <Lead bangla big="স্বাগতম" name={view.firstName} sub={`Check-out ${weekDay(view.checkOut)}, ${clock(stay.checkOut)}`} />
          <Wifi stay={stay} />
          <CollabPosts collab={view.collab} />
          <section className="gp-glass gp-three mt-2" aria-label="Ask for something">
            <a href={cafe ? orderLink(cafe) : stay.cafe.orderUrl} target="_blank" rel="noreferrer"><FoodIcon size="md" className="gp-icon" />Order food</a>
            {grocer
              ? <a href={orderLink(grocer)} target="_blank" rel="noreferrer"><BasketIcon size="md" className="gp-icon" />Groceries</a>
              : <button type="button" onClick={() => setTab('help')}><PhoneIcon size="md" className="gp-icon" />Contacts</button>}
            <a href={stay.hostWhatsappUrl} target="_blank" rel="noreferrer"><WhatsappIcon size="md" className="gp-icon" />Message us</a>
          </section>
        </>
      )}

      {tab === 'stay' && (
        <>
          <Lead big={clock(stay.checkOut)} name={`Check-out, ${weekDay(view.checkOut)}`} sub={`Check-in ${weekDay(view.checkIn)}, ${clock(stay.checkIn)}`} />
          <section className="gp-glass gp-tight">
            <Row href={stay.mapsUrl} title="Directions to the villa" note="Opens Google Maps" end={<MapPinIcon size="md" className="gp-icon" />} />
            <Row href={askHost(stay, 'Hi, could we have a room heater at Sobuj Potro?')} title="Room heater" note={[heater?.charge, 'by payment link'].filter(Boolean).join(', ')} end={<Mark>Ask</Mark>} />
            {heavy && <Row title="Heavy appliances, one at a time" note="Several at once can damage the wiring" />}
          </section>
          {stay.arrival && (
            <section className="gp-glass gp-tight">
              <p className="gp-strong mt-2">Finding the house</p>
              <p className="gp-small mb-2 whitespace-pre-line">{stay.arrival}</p>
            </section>
          )}
          <section className="gp-glass gp-tight" aria-labelledby="leave">
            <h2 id="leave" className="gp-strong mt-2">Before you leave</h2>
            <ol>
              <li>Switch off the All-Outs, fans, lights and AC.</li>
              <li>Leave the patio and kitchen reasonably clean.</li>
              <li>Call {caretaker?.name || host.name} to check the villa with you and take the keys.</li>
              <li>Your {formatRupees(view.amountPaise)} comes back: 2 to 3 hours by UPI, 5 to 7 business days by card.</li>
            </ol>
          </section>
        </>
      )}

      {tab === 'explore' && (
        <>
          {mela
            ? <Lead big="6 km" name="to Poush Mela" sub={`On till ${shortDay(MELA.to)}. Carry a cloth bag, and leave early.`} />
            : <Lead big={near.distance.replace('~', '')} name={<a href={placeMapsUrl(near)} target="_blank" rel="noreferrer" className="underline underline-offset-4">to {near.title}</a>} sub={near.note} />}
          <section className="gp-glass gp-tight" aria-label="Places nearby, by road from our door">
            <p className="gp-small" style={{ paddingTop: 8 }}>Tap a place to open it in Google Maps.</p>
            {EXPLORE.map(({ group, places }, i) => (
              <details key={group} name="places" open={i === 0}>
                <summary>{group}<CaretDownIcon className="gp-icon" /></summary>
                {places.filter((p) => mela || p !== near).map((p) => <Row key={p.title} href={placeMapsUrl(p)} title={p.title} note={p.note} end={<Mark>{p.distance.replace('~', '')}</Mark>} />)}
              </details>
            ))}
          </section>
        </>
      )}

      {tab === 'help' && (
        <>
          <Lead big={<a href="tel:112" data-testid="link-emergency">112</a>} name="Emergency, tap to call" sub={stay.helplines.replace(/^All emergencies 112 · /, '').split(' · ').join(', ')} />
          <section className="gp-glass gp-tight">
            <Person contact={host} role="Your host, any time" wa={stay.hostWhatsappUrl} />
            {caretaker && <Person contact={caretaker} role={`Caretaker, until ${until}`} wa={waUrl(caretaker.phone)} />}
          </section>
          {others.length > 0 && (
            <section className="gp-glass gp-tight">
              {others.map((c) => {
                const order = c === cafe || c === grocer;
                return <Row key={`${c.label}-${c.phone}`} href={order ? orderLink(c) : phoneHref(c.phone)} title={plain(c.label)} note={[c.name, c.label.match(/\((.*)\)$/)?.[1]].filter(Boolean).join(', ')} end={<Mark>{order ? 'Order' : 'Call'}</Mark>} />;
              })}
            </section>
          )}
        </>
      )}

      {tab === 'rules' && <Rules stay={stay} amount={formatRupees(view.amountPaise)} heavy={heavy} />}
    </GuestShell>
  );
}

const Mark = ({ children }: { children: ReactNode }) => <span className="gp-mark">{children}</span>;

/** One line of a list: what it is, a note, and what a tap does. Web links open beside the page, calls in place. */
function Row({ title, note, end, href }: { title: string; note?: string; end?: ReactNode; href?: string }) {
  const inner = <><span><b>{title}</b>{note && <span className="gp-small">{note}</span>}</span>{end}</>;
  if (!href) return <div className="gp-li">{inner}</div>;
  return <a href={href} {...(href.startsWith('tel:') ? {} : { target: '_blank', rel: 'noreferrer' })} className="gp-li">{inner}</a>;
}

function Person({ contact, role, wa }: { contact: Contact; role: string; wa: string }) {
  const name = contact.name || plain(contact.label);
  return (
    <div className="gp-li">
      <span><b>{name}</b><span className="gp-small">{role}</span></span>
      <a href={wa} target="_blank" rel="noreferrer" aria-label={`WhatsApp ${name}`} className="gp-round gp-round--on"><WhatsappIcon size="md" /></a>
      <a href={phoneHref(contact.phone)} aria-label={`Call ${name}`} className="gp-round"><PhoneIcon size="md" /></a>
    </div>
  );
}

/**
 * Owner, 28 Dec 2026: "it should offer QR and offer connect to wifi", and "dont show the password....keep
 * option of copying". So the password is never drawn, also when copying fails. A web page
 * can't join a phone to Wi-Fi, so Connect copies the password and shows the two steps left in the phone's settings.
 */
function Wifi({ stay }: { stay: Stay }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(''); // the password that was copied, so a changed one asks to be copied again
  const [blocked, setBlocked] = useState(false);
  const copy = async () => {
    const ok = await copyText(stay.wifiPassword);
    setBlocked(!ok);
    if (ok) setCopied(stay.wifiPassword);
  };
  const askWifi = askHost(stay, 'Hi, please send me the Wi-Fi password for Sobuj Potro.');
  if (!stay.wifiPassword) {
    // The host is alerted when this shows (routes/deposit.ts); this gets the guest an answer without hunting for anyone.
    return (
      <section aria-label="Wi-Fi" className="gp-glass gp-panel" data-testid="text-stay-wifi">
        <p className="gp-small">Wi-Fi</p>
        <p className="gp-name mb-4">{stay.wifiSsid}</p>
        <a href={askWifi} target="_blank" rel="noreferrer" className="gp-go" data-testid="link-wifi-host">
          <WhatsappIcon size="md" weight="fill" /> Get the password on WhatsApp
        </a>
      </section>
    );
  }
  const qr = stay.wifiQrSvg;
  return (
    <>
      {open && (
        <Sheet title="Connect to Wi-Fi" onClose={() => setOpen(false)}>
          <p className="gp-strong mt-2">On this phone</p>
          <ol>
            <li>Copy the password.</li>
            <li>Open Wi-Fi in your phone's settings and choose <b className="gp-strong">{stay.wifiSsid}</b>.</li>
            <li>Paste the password and join.</li>
          </ol>
          <button type="button" onClick={() => void copy()} className="gp-go"><CopyIcon size="md" /> <span role="status">{copied === stay.wifiPassword ? 'Password copied' : 'Copy password'}</span></button>
          {blocked && (
            <div role="alert" className="mt-2">
              <p>This browser doesn't allow copying.</p>
              <a href={askWifi} target="_blank" rel="noreferrer" className="gp-or">Get the password on WhatsApp</a>
            </div>
          )}
          {qr && (
            <>
              <p className="gp-strong mt-2 mb-4">On another phone or tablet, scan this</p>
              <div className="gp-qr gp-big-qr" role="img" aria-label="Wi-Fi QR code" dangerouslySetInnerHTML={{ __html: qr }} />
            </>
          )}
        </Sheet>
      )}
      <section aria-label="Wi-Fi" className="gp-glass gp-panel" data-testid="text-stay-wifi">
        <div className="gp-net">
          <div>
            <p className="gp-small">Wi-Fi</p>
            <strong>{stay.wifiSsid}</strong>
            {qr && <p className="gp-small">Scan from another phone to join</p>}
          </div>
          {qr && <div className="gp-qr" role="img" aria-label="Scan with another phone to join the Wi-Fi" dangerouslySetInnerHTML={{ __html: qr }} />}
        </div>
        <button type="button" onClick={() => { setOpen(true); void copy(); }} aria-haspopup="dialog" className="gp-go" data-testid="button-wifi-connect">Connect to Wi-Fi</button>
      </section>
    </>
  );
}

function Rules({ stay, amount, heavy }: { stay: Stay; amount: string; heavy?: Stay['houseRules'][number] }) {
  const used = new Set(RULE_GROUPS.flatMap(([, t]) => t));
  const groups = [
    ...RULE_GROUPS.map(([name, titles]) => [name, stay.houseRules.filter((r) => titles.includes(r.title))] as const),
    ['More', stay.houseRules.filter((r) => !used.has(r.title))] as const,
  ].filter(([, rules]) => rules.length);
  return (
    <>
      <Lead big={amount} name="Your deposit, held safely" sub="Any charge below comes out of it." />
      <section className="gp-glass gp-tight">
        {/* Owner, 22 Dec 2026, on this rule: "I didn't see any notice". So it stays open, above the rest. */}
        {heavy && <div role="note" data-testid="text-appliance-notice"><Row title="Heavy appliances, one at a time" note={heavy.text} /></div>}
        {groups.map(([name, rules]) => (
          <details key={name} name="rules">
            <summary>{name}<CaretDownIcon className="gp-icon" /></summary>
            {rules.map((r) => <p key={r.title}><b>{r.title}.</b> {r.text} {r.charge && <b>{r.charge}.</b>}</p>)}
          </details>
        ))}
      </section>
      <p className="gp-glass gp-tight gp-small">
        {stay.notices.find((n) => /neighbour/i.test(n))}{' '}
        <a href={stay.houseRulesUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2">All rules</a>
      </p>
    </>
  );
}

/**
 * Owner, 22 Dec 2026: "an SOS floating button which on clicking expands to give the emergency
 * contacts" and "SOS on clicking will alert me always". A press alerts the host at once
 * (POST /api/deposit/sos) and opens the numbers to call.
 */
function Sos({ token, people, caretaker, until }: { token: string; people: Contact[]; caretaker?: Contact; until: string }) {
  const [open, setOpen] = useState(false);
  const [alerted, setAlerted] = useState<'sending' | 'sent' | 'failed'>('sending');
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
      <button type="button" onClick={() => void press()} aria-haspopup="dialog" className="gp-sos" data-testid="button-sos">SOS</button>
      {open && (
        <Sheet title="Emergency help" onClose={() => setOpen(false)}>
          <p className="gp-small" role="status">
            {alerted === 'sent' ? 'Your host has been alerted and will call you.' : alerted === 'failed' ? "We couldn't alert your host. Please call below." : 'Alerting your host…'}
          </p>
          <a href="tel:112" className="gp-go gp-red"><span>All emergencies</span><b>112</b></a>
          {people.map((p) => (
            <Row key={`${p.label}-${p.phone}`} href={phoneHref(p.phone)} title={p.name || plain(p.label)} note={p === caretaker ? `Caretaker, until ${until}` : p.name ? plain(p.label) : p.phone} end={<Mark>Call</Mark>} />
          ))}
        </Sheet>
      )}
    </>
  );
}
