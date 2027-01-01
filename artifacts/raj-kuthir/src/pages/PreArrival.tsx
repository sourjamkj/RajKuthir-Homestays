import { useEffect, useMemo, useRef, useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from 'react';
import { CameraIcon, CaretDownIcon, CheckCircleIcon, ExternalIcon, SpinnerIcon, UploadIcon } from '@/components/icons';
import { GuestShell, Lead, MessageHost, PanelError } from '@/components/GuestShell';
import { stayDates, todayInIndia } from '@/lib/stay-view';
import IdCamera from '@/components/IdCamera';
import { DIGILOCKER_STEPS, DIGILOCKER_URL } from '@/lib/id-camera';
import { ID_TYPES, PDF_BOTH_SIDES, UPLOAD_INSTRUCTIONS, extraGuestPerNightPaise, requiredSides, type ExtraGuestRates, type IdTypeKey } from '@/lib/id-upload';
import { MAX_TOTAL_BYTES, blobToBase64, checkIdPhoto, sizeText, type PhotoCheck } from '@/lib/id-photo-check';

/**
 * THE TOKEN LIVES IN THE URL FRAGMENT, NOT THE PATH.
 *
 * It is a bearer credential: whoever holds it can file this guest's identity
 * documents. In a path or query string it would be written verbatim into the
 * Railway proxy access log, sent to any third-party asset in a Referer header,
 * and kept in browser history — the same reasoning that keeps the booking
 * reference out of the /welcome URL (see the note in routes/guest.ts). A
 * fragment is never transmitted to any server: the browser holds it locally,
 * and it is exchanged for booking data over POST exactly as before.
 */
function tokenFromFragment(): string {
  if (typeof window === 'undefined') return '';
  return decodeURIComponent(window.location.hash.replace(/^#/, '')).trim();
}

type PartyGuest = { slot: number; name: string; age: 'adult' | 'child'; idType: IdTypeKey };
type Lookup = {
  booking: { reference: string | null; guestName: string | null; guestPhone: string | null; checkIn: string; checkOut: string; guests: number | null; pets: number | null };
  /** What we already hold about the booking contact; filled details are not asked again. */
  contact?: { email: string | null; address: string | null; country: string | null };
  /** Every guest's ID is verified. */
  complete?: boolean;
  /** The booking's deposit page, which opens the stay page once everything is in. */
  next?: string | null;
  verificationDeadline: string;
  deadlinePassed: boolean;
  status: string;
  /** Set when the owner turned down the last upload; the reason is shown here. */
  rejection?: { reason: string | null } | null;
  /** Owner's switch: show how to download an ID from DigiLocker and upload it here. */
  digilockerHelp?: boolean;
  party?: {
    booked: number;
    accepted: PartyGuest[];
    rejected: Array<PartyGuest & { reason: string | null; removable?: boolean }>;
    extraRates: ExtraGuestRates | null;
  };
};

/*
 * Photos are checked and made smaller on the phone (id-photo-check.ts); the
 * server requires its MIME allowlist and checks the bytes match it.
 */
const DOCUMENT_ACCEPT = 'image/jpeg,image/png,application/pdf,.jpg,.jpeg,.png,.pdf';

type SlotFile = { checking: true } | PhotoCheck;
type Card = { slot: number; name: string; age: 'adult' | 'child'; idType: IdTypeKey; foreign: boolean; files: Record<string, SlotFile>; reason?: string | null; added?: boolean; removable?: boolean; both?: boolean };

const blankCard = (slot: number, name = '', added = false): Card => ({ slot, name, age: 'adult', idType: 'aadhaar', foreign: false, files: {}, added });

function nightsBetween(a: string, b: string): number {
  return Math.max(1, Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000));
}

/**
 * The photos this card still needs. A PDF in the front slot of a two-sided
 * ID covers the back as well (the e-Aadhaar is one PDF with both sides).
 */
function cardSides(card: Card): string[] {
  const sides = requiredSides(card.idType, card.foreign);
  const front = card.files.Front;
  const pdfFront = front && 'ok' in front && front.ok && front.mimeType === 'application/pdf';
  return (pdfFront || card.both) && sides.includes('Back') ? sides.filter((s) => s !== 'Back') : sides;
}

/** What stops this card going up: repeated files by side, and everything still missing in words; complete when nothing is. */
function cardProblems(card: Card, allCards: Card[]): { complete: boolean; dupes: Record<string, string>; missing: string[] } {
  const dupes: Record<string, string> = {};
  const sides = cardSides(card);
  for (const side of sides) {
    const file = card.files[side];
    if (!file || !('ok' in file) || !file.ok) continue;
    for (const other of allCards) {
      for (const [otherSide, otherFile] of Object.entries(other.files)) {
        if (other === card && otherSide === side) continue;
        if (!cardSides(other).includes(otherSide)) continue;
        if (otherFile && 'ok' in otherFile && otherFile.ok && otherFile.hash === file.hash) {
          dupes[side] = other === card ? `This is the same file as the ${otherSide.toLowerCase()}. Add the other side.` : `This file is already used for Guest ${other.slot}. Each guest needs their own ID.`;
        }
      }
    }
  }
  const missing = card.name.trim() ? [] : ['name'];
  for (const side of sides) {
    const file = card.files[side];
    const label = side === 'Indian visa' ? side : side.toLowerCase();
    if (!file) missing.push(label);
    else if ('checking' in file) missing.push(`${label} (still checking)`);
    else if (!file.ok || dupes[side]) missing.push(`a new ${label}`);
  }
  return { complete: missing.length === 0, dupes, missing };
}

/** Set when the check-in page holds this form: its own link, and the deposit step shown under it. */
type Embedded = { token?: string; ids?: 'needed' | 'checking' | 'done'; onSaved?: () => void; children?: ReactNode };

export default function PreArrival({ token: stayToken, ids, onSaved, children }: Embedded = {}) {
  const embedded = stayToken !== undefined;
  const [token] = useState(() => stayToken ?? tokenFromFragment());
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<false | 'submitted' | 'verified'>(false);
  // Bumped after Claude turns an ID down, to reload the page with the reasons.
  const [reload, setReload] = useState(0);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [address, setAddress] = useState('');
  // Nationality decides whether a Form C is needed (foreign guests, within
  // 24 hours of arrival), so it is asked for rather than guessed.
  const [country, setCountry] = useState('India');
  const foreignGuest = !/^\s*(india|indian|bharat|in)\s*$/i.test(country) && country.trim() !== '';
  const [cards, setCards] = useState<Card[]>([]);
  const [editing, setEditing] = useState(false);
  const [next, setNext] = useState<string | null>(null);
  const [camera, setCamera] = useState<{ slot: number; side: string; label: string } | null>(null);

  useEffect(() => {
    document.title = `${embedded ? 'Check in' : 'Pre-arrival verification'} | Raj Kuthir Homestays – Sobuj Potro`;
    document.querySelector('meta[name="robots"]')?.remove();
    const meta = document.createElement('meta'); meta.name = 'robots'; meta.content = 'noindex, nofollow'; document.head.appendChild(meta);

    // The fragment is deliberately left in the address bar rather than cleared
    // with replaceState: a guest whose upload fails will reload the page, and
    // clearing it would strand them on a link they cannot get back. It never
    // leaves their own browser, which is the exposure that mattered.
    if (!token) {
      setError('This verification link is incomplete. Please open the full link from your WhatsApp message.');
      return () => meta.remove();
    }

    fetch('/api/guest/onboarding/lookup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })
      .then(async (r) => { const b = await r.json(); if (!r.ok) throw new Error(b.error); return b as Lookup; })
      .then((data) => {
        // Every ID link, old or new, lands on the one Check in page. A guest whose IDs are all in stays here,
        // as does anyone on check-out day, when that page no longer shows the ID step.
        if (!embedded && data.next && !data.complete && data.booking.checkOut > todayInIndia()) { window.location.replace(data.next); return; }
        setLookup(data);
        setName(data.booking.guestName ?? '');
        setPhone(data.booking.guestPhone ?? '');
        setEmail(data.contact?.email ?? '');
        setAddress(data.contact?.address ?? '');
        setCountry(data.contact?.country || 'India');
        setNext(data.next ?? null);
        const booked = Math.max(1, data.party?.booked ?? data.booking.guests ?? 1);
        const accepted = new Set((data.party?.accepted ?? []).map((g) => g.slot));
        const rejected = new Map((data.party?.rejected ?? []).map((g) => [g.slot, g]));
        // One card per guest still to do: the rejected ones (with the reason),
        // then any booked guest not yet uploaded. Accepted guests stay locked.
        const todo: Card[] = [...rejected.values()].map((r) => ({ ...blankCard(r.slot, r.name), age: r.age, idType: r.idType, reason: r.reason, added: r.slot > booked, removable: r.removable }));
        // Blank cards only for guests still short: an extra guest already accepted counts.
        for (let slot = 1; accepted.size + todo.length < booked; slot += 1) {
          if (!accepted.has(slot) && !rejected.has(slot)) todo.push(blankCard(slot, slot === 1 && accepted.size === 0 ? data.booking.guestName ?? '' : ''));
        }
        todo.sort((a, b) => a.slot - b.slot);
        setCards(todo);
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'This link is unavailable.'));
    return () => meta.remove();
  }, [token, reload]);

  const update = (slot: number, change: (card: Card) => Card) => setCards((all) => all.map((c) => (c.slot === slot ? change(c) : c)));

  // The latest pick per slot and side: a slower earlier check never overwrites it.
  const picks = useRef<Record<string, number>>({});
  const addFile = async (slot: number, side: string, file: File | undefined) => {
    if (!file) return;
    const key = `${slot}:${side}`;
    const pick = (picks.current[key] = (picks.current[key] ?? 0) + 1);
    update(slot, (c) => ({ ...c, files: { ...c.files, [side]: { checking: true } }, ...(side === 'Front' ? { both: false } : {}) }));
    let result = await checkIdPhoto(file);
    let both = false;
    const card = cards.find((c) => c.slot === slot);
    if (result.ok && card) {
      // Is it really that ID? Asked at once; no answer means it is checked after submit.
      const answer = await blobToBase64(result.blob)
        .then((dataBase64) => fetch('/api/guest/onboarding/check', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(30_000),
          body: JSON.stringify({ token, name: card.name.trim(), idType: card.idType, side, filename: (result as Extract<PhotoCheck, { ok: true }>).filename, mimeType: (result as Extract<PhotoCheck, { ok: true }>).mimeType, dataBase64 }),
        }))
        .then((r) => r.json() as Promise<{ checked?: boolean; ok?: boolean; reason?: string | null; bothSides?: boolean }>)
        .catch(() => null);
      if (answer?.checked && !answer.ok) result = { ok: false, message: `${answer.reason ?? 'That is not the ID asked for'}.`, previewUrl: result.previewUrl };
      else if (answer?.checked) {
        both = Boolean(answer.bothSides) && side === 'Front';
        result = { ...result, note: both ? 'Checked: this shows both front and back.' : 'Checked: looks right.' };
      } else result = { ...result, note: `${result.note} We couldn't check it just now, so it is checked after you submit.` };
    }
    if (picks.current[key] !== pick) return;
    update(slot, (c) => ({ ...c, files: { ...c.files, [side]: result }, ...(both ? { both: true } : {}) }));
  };

  const accepted = lookup?.party?.accepted ?? [];
  const booked = Math.max(1, lookup?.party?.booked ?? lookup?.booking.guests ?? 1);
  const listed = accepted.length + cards.length;
  const status = useMemo(() => cards.map((c) => cardProblems(c, cards)), [cards]);
  const doneCount = status.filter((s) => s.complete).length;
  const totalBytes = cards.reduce((n, c) => n + cardSides(c).reduce((m, side) => {
    const f = c.files[side];
    return m + (f && 'ok' in f && f.ok ? f.blob.size : 0);
  }, 0), 0);
  const tooBig = totalBytes > MAX_TOTAL_BYTES;
  const ready = cards.length > 0 && doneCount === cards.length && !tooBig;
  const nights = lookup ? nightsBetween(lookup.booking.checkIn, lookup.booking.checkOut) : 1;
  const extraPerNight = lookup?.party?.extraRates ? extraGuestPerNightPaise(booked, listed, lookup.party.extraRates) : 0;

  const addGuest = () => {
    const used = new Set([...accepted.map((g) => g.slot), ...cards.map((c) => c.slot)]);
    let slot = 1;
    while (used.has(slot)) slot += 1;
    setCards((all) => [...all, blankCard(slot, '', true)]);
  };

  const removeEntry = async (slot: number) => {
    setError(null);
    try {
      const r = await fetch('/api/guest/onboarding/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, slot }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.error ?? 'Could not remove that entry.');
      setLookup(null);
      setReload((n) => n + 1);
      onSaved?.();
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not remove that entry.'); }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!lookup || saving || !ready) return;
    setSaving(true); setError(null);
    try {
      const guests = await Promise.all(cards.map(async (c) => ({
        slot: c.slot,
        name: c.name.trim(),
        age: c.age,
        idType: c.idType,
        foreign: c.foreign,
        files: await Promise.all(cardSides(c).map(async (side) => {
          const f = c.files[side] as Extract<PhotoCheck, { ok: true }>;
          const both = side === 'Front' && (f.mimeType === 'application/pdf' || c.both) && requiredSides(c.idType, c.foreign).includes('Back');
          return { side: both ? PDF_BOTH_SIDES : side, originalFilename: f.filename, mimeType: f.mimeType, dataBase64: await blobToBase64(f.blob) };
        })),
      })));
      const response = await fetch('/api/guest/onboarding/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, fullName: name, phone, email, address, country, guests }) });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body?.error ?? 'Could not save your verification.');
      // IDs Claude turned down come back as cards with the reason; the rest stay done.
      if (Array.isArray(body?.rejected) && body.rejected.length) { setLookup(null); setReload((n) => n + 1); window.scrollTo(0, 0); }
      else {
        setNext(body?.next ?? next);
        setSaved(body?.status === 'verified' ? 'verified' : 'submitted');
        window.scrollTo(0, 0);
        onSaved?.();
      }
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not save your verification.'); }
    finally { setSaving(false); }
  };

  if (!lookup) return (
    <GuestShell pane="opening">
      <Lead bangla big="নমস্কার" name={error ? 'Verification link unavailable' : 'Opening your page'} />
      <section className="gp-glass gp-panel">
        {error ? <><PanelError>{error}</PanelError><MessageHost /></> : <p className="flex items-center gap-2" role="status"><SpinnerIcon className="animate-spin" /> One moment…</p>}
      </section>
      {children}
    </GuestShell>
  );

  const deadline = new Date(lookup.verificationDeadline);
  const fixing = accepted.length > 0;
  const who = `${(lookup.booking.guestName ?? 'Guest').split(/\s+/)[0]}, ${stayDates(lookup.booking.checkIn, lookup.booking.checkOut)} · ${booked} guest${booked === 1 ? '' : 's'}${lookup.booking.pets ? ` · ${lookup.booking.pets} pet${lookup.booking.pets === 1 ? '' : 's'}` : ''}`;

  // Nothing left to add (all sent, being checked) reads as received, not as an empty form.
  const done = saved || (lookup.complete && !cards.some((c) => c.added || c.reason) ? 'verified' : embedded && ids === 'checking' && !cards.length ? 'submitted' : false);
  if (done) return (
    <GuestShell pane="done">
      <Lead bangla big="ধন্যবাদ" name={done === 'verified' ? 'IDs verified' : 'IDs received'} sub={who} />
      <section className="gp-glass gp-panel">
        <p className="mb-4">{done === 'verified'
          ? 'Every ID is verified. Your check-in details open on check-in day, once the refundable deposit is paid too.'
          : 'Your documents have been submitted for review. Please keep your phone available in case we need clarification. Your check-in details open once they pass and the deposit is paid.'}</p>
        {next && !embedded && <a href={next} className="gp-go" data-testid="link-continue">Continue</a>}
        {!saved && <button type="button" className="gp-or" onClick={addGuest}>+ Someone extra is coming</button>}
        {!embedded && <MessageHost />}
      </section>
      {children}
    </GuestShell>
  );

  // What we already hold shows as text; only what is missing (or being corrected) is asked for.
  const known = { name: lookup.booking.guestName, phone: lookup.booking.guestPhone, email: lookup.contact?.email, address: lookup.contact?.address, country: lookup.contact?.country };
  const detail = (key: keyof typeof known, label: string, value: string, set: (v: string) => void, props: InputHTMLAttributes<HTMLInputElement> = {}) =>
    known[key] && !editing
      ? <div className="gp-li" key={key}><span><span className="gp-small">{label}</span><b className="gp-pass">{value}</b></span></div>
      : <label className="gp-field" key={key}>{label}<input {...props} value={value} onChange={(e) => set(e.target.value)} data-testid={`input-prearrival-${key}`} /></label>;

  return <>
    <GuestShell pane="ids">
      <Lead bangla big="নমস্কার" name={embedded ? 'Check in' : 'Verify your stay'} sub={who} />
      <section className="gp-glass gp-panel">
        {embedded && <p className="gp-strong mb-2">Step 1: photo IDs</p>}
        <p className="mb-4">Please add one photo ID for each guest staying at Raj Kuthir Homestays – Sobuj Potro. Photos are checked on your phone first, so you can retake any that will not be accepted.</p>
        <p className="gp-strong">Complete at least 48 hours before check-in</p>
        <p>Deadline: <b className="gp-strong">{deadline.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })}</b>.{lookup.deadlinePassed && ' It has passed, so please add the IDs now.'}</p>
        <p className="gp-small gp-mark mt-2" style={{ whiteSpace: 'normal' }}>Failure to complete mandatory verification may result in check-in being denied without refund, in accordance with the booking terms.</p>
      </section>

      <form onSubmit={submit}>
        {lookup.rejection && <section className="gp-glass gp-panel" role="alert" data-testid="text-prearrival-rejected"><p className="gp-strong">{fixing ? 'Some IDs need to be uploaded again' : 'Your earlier upload was not accepted'}</p>{!fixing && <p>Reason: {lookup.rejection.reason || 'The documents could not be verified.'}</p>}<p className="gp-small">{fixing ? 'Only the guests below need a new upload. The others are already accepted.' : 'Please upload again, following the checklist below.'}</p></section>}

        <section className="gp-glass gp-tight">
          <p className="gp-strong mt-2">Your details, from your booking</p>
          {detail('name', 'Booking contact', name, setName, { required: true, autoComplete: 'name' })}
          {detail('phone', 'Mobile number', phone, setPhone, { required: true, type: 'tel', autoComplete: 'tel' })}
          {detail('email', 'Email', email, setEmail, { type: 'email', autoComplete: 'email', placeholder: 'Optional: for your booking confirmation' })}
          {detail('address', 'Address', address, setAddress, { autoComplete: 'street-address', placeholder: 'Optional' })}
          {detail('country', 'Nationality', country, setCountry, { required: true, autoComplete: 'country-name' })}
          {foreignGuest && <p className="gp-small mb-2" data-testid="text-prearrival-foreign">For guests who are not Indian nationals, please upload the photo page of your passport and your Indian visa. We file the Form C with the Foreigners Regional Registration Office within 24 hours of arrival, as the law requires.</p>}
          {!editing && Object.values(known).some(Boolean) && <button type="button" className="gp-or" onClick={() => setEditing(true)} data-testid="button-edit-details">Something wrong? Edit</button>}
        </section>

        <section className="gp-glass gp-tight">
          <details open>
            <summary>How to upload<CaretDownIcon className="gp-icon" /></summary>
            <p>Tap <b>Use camera</b> to photograph each ID right here, or <b>Choose file</b> to pick a photo or PDF already on your phone.</p>
            <ul className="gp-bullets" data-testid="list-prearrival-instructions">{UPLOAD_INSTRUCTIONS.map((line) => <li key={line}>{line}</li>)}</ul>
          </details>
          {lookup.digilockerHelp && <details data-testid="panel-prearrival-digilocker"><summary>Your ID is in DigiLocker?<CaretDownIcon className="gp-icon" /></summary><ol className="gp-small">{DIGILOCKER_STEPS.map((line) => <li key={line}>{line}</li>)}</ol><a href={DIGILOCKER_URL} target="_blank" rel="noopener noreferrer" className="gp-or">Open DigiLocker <ExternalIcon /></a></details>}
        </section>

        <section className="gp-glass gp-tight">
          <div className="gp-li"><span><b>{accepted.length + doneCount} of {accepted.length + cards.length} guest{accepted.length + cards.length === 1 ? '' : 's'} ready</b><span className="gp-small">Booked for {booked} · {listed} listed</span></span></div>
          {accepted.map((g) => <div key={`ok-${g.slot}`} className="gp-li" data-testid={`card-accepted-${g.slot}`}><span><b>{g.name}</b><span className="gp-small">Guest {g.slot} · {ID_TYPES[g.idType]?.label ?? 'ID'}</span></span><span className="gp-mark"><CheckCircleIcon /> Received</span></div>)}
        </section>

        {cards.map((card, index) => {
          const { complete, dupes } = status[index]!;
          const types = (Object.entries(ID_TYPES) as Array<[IdTypeKey, (typeof ID_TYPES)[IdTypeKey]]>).filter(([, t]) => (card.age === 'child' ? t.child : t.adult));
          return <fieldset key={card.slot} className="gp-glass gp-panel" data-testid={`card-guest-${card.slot}`}>
            <div className="gp-li">
              <legend className="contents"><span className="gp-strong">Guest {card.slot}{card.added && listed > booked ? ' · extra' : ''}</span></legend>
              <span className="flex items-center gap-2">{complete ? <span className="gp-mark">Ready</span> : <span className="gp-mark">Needs ID</span>}{((card.added && !card.reason) || (card.removable && listed > booked)) && <button type="button" onClick={() => (card.removable ? void removeEntry(card.slot) : setCards((all) => all.filter((c) => c.slot !== card.slot)))} className="gp-small underline min-h-11">Remove</button>}</span>
            </div>
            {card.reason && <p className="gp-strong mb-2" role="alert">Not accepted: {card.reason}</p>}
            <div>
              <label className="gp-field">Full name as on the ID<input required value={card.name} onChange={(e) => update(card.slot, (c) => ({ ...c, name: e.target.value }))} data-testid={`input-guest-name-${card.slot}`}/></label>
              <div className="gp-two">
              <label className="gp-field">Guest is<select value={card.age} onChange={(e) => update(card.slot, (c) => { const age = e.target.value as Card['age']; const ok = age === 'child' ? ID_TYPES[c.idType].child : ID_TYPES[c.idType].adult; return { ...c, age, ...(ok ? {} : { idType: age === 'child' ? 'school' : 'aadhaar', files: {} }) }; })} ><option value="adult">Adult</option><option value="child">Child (under 18)</option></select></label>
              <label className="gp-field">ID type<select value={card.idType} onChange={(e) => update(card.slot, (c) => ({ ...c, idType: e.target.value as IdTypeKey, files: {} }))} data-testid={`select-id-type-${card.slot}`}>{types.map(([key, t]) => <option key={key} value={key}>{t.label}</option>)}</select></label>
              </div>
            </div>
            {card.idType === 'passport' && <label className="gp-small flex items-center gap-2 min-h-11"><input type="checkbox" checked={card.foreign} onChange={(e) => update(card.slot, (c) => ({ ...c, foreign: e.target.checked }))}/> Not an Indian national (add the visa page)</label>}
            <div>
              {cardSides(card).map((side) => {
                const file = card.files[side];
                const checking = Boolean(file && 'checking' in file);
                const ok = file && 'ok' in file && file.ok && !dupes[side];
                const bad = file && 'ok' in file && (!file.ok || dupes[side]);
                const preview = file && 'previewUrl' in file ? file.previewUrl : null;
                const inputId = `id-${card.slot}-${side.replace(/\W/g, '')}`;
                const sideLabel = side === 'Front' && requiredSides(card.idType, card.foreign).includes('Back') ? 'Front (or one photo or PDF with both sides)' : side;
                const openCamera = () => setCamera({ slot: card.slot, side, label: `${side} of ${card.name.trim() || `Guest ${card.slot}`}'s ${ID_TYPES[card.idType].label}` });
                return <div key={side} className="mt-4">
                  <div className="flex items-center justify-between gap-2"><span className="gp-strong">{sideLabel}</span>{file && !checking && <span className="flex gap-3"><button type="button" onClick={openCamera} className="gp-mark min-h-11">Retake</button><label htmlFor={inputId} className="gp-mark cursor-pointer min-h-11 flex items-center">Choose file</label></span>}</div>
                  {preview && <img src={preview} alt={`${side} of ${card.name || `guest ${card.slot}`}'s ID`} className="aspect-[1.6] w-full max-w-full rounded-2xl object-cover"/>}
                  {checking ? <p className="gp-small flex items-center gap-2"><SpinnerIcon className="animate-spin"/> Checking your ID…</p>
                    : file && 'ok' in file ? <p className={ok ? 'gp-small' : 'gp-small gp-strong'} role={bad ? 'alert' : undefined}>{dupes[side] ?? (file.ok ? (file.mimeType === 'application/pdf' && side === 'Front' && requiredSides(card.idType, card.foreign).includes('Back') ? `${file.note} · covers front and back` : file.warn ?? file.note) : file.message)}</p>
                    : <div className="gp-two mt-2"><button type="button" onClick={openCamera} className="gp-go" data-testid={`button-camera-${card.slot}-${side.replace(/\W/g, '')}`}><CameraIcon /> Use camera</button><label htmlFor={inputId} className="gp-go gp-line cursor-pointer"><UploadIcon /> Choose file</label></div>}
                  {side === 'Front' && requiredSides(card.idType, card.foreign).includes('Back') && file && 'ok' in file && file.ok && file.mimeType !== 'application/pdf' && <label className="gp-small flex items-center gap-2 min-h-11"><input type="checkbox" checked={Boolean(card.both)} onChange={(e) => update(card.slot, (c) => ({ ...c, both: e.target.checked }))} data-testid={`check-both-${card.slot}`} /> This one photo shows both front and back</label>}
                  <input id={inputId} type="file" accept={DOCUMENT_ACCEPT} className="sr-only" tabIndex={-1} onChange={(e) => { void addFile(card.slot, side, e.target.files?.[0]); e.target.value = ''; }} data-testid={`input-file-${card.slot}-${side.replace(/\W/g, '')}`}/>
                </div>;
              })}
            </div>
          </fieldset>;
        })}

        <section className="gp-glass gp-panel">
          <button type="button" onClick={addGuest} className="gp-or mt-0 mb-2" data-testid="button-add-guest">+ Someone extra is coming</button>
          {listed > booked && <p className="mb-4" data-testid="text-extra-guests"><b className="gp-strong">{listed - booked} more guest{listed - booked === 1 ? '' : 's'} than booked.</b> {extraPerNight > 0 ? `The extra charge is about ₹${(extraPerNight / 100).toLocaleString('en-IN')} a night (₹${((extraPerNight * nights) / 100).toLocaleString('en-IN')} for ${nights} night${nights === 1 ? '' : 's'}), payable at check-in.` : 'Any extra charge is payable at check-in.'} We'll confirm on WhatsApp.</p>}
          {tooBig && <PanelError>These files add up to {sizeText(totalBytes)}, more than one upload can carry. Use camera photos instead of large PDFs.</PanelError>}
          {error && <PanelError>{error}</PanelError>}
          <button disabled={saving || !ready} className="gp-go" data-testid="button-submit-verification">{saving ? <SpinnerIcon className="animate-spin" /> : <CheckCircleIcon />} {saving ? 'Checking your IDs…' : 'Submit verification'}</button>
          {!ready && !tooBig && cards.length > 0 && <div className="gp-small mt-4" role="status" data-testid="text-missing">
            <p className="gp-strong">Still needed before you can submit:</p>
            {cards.map((c, i) => status[i]!.missing.length > 0 && <p key={c.slot}>Guest {c.slot}: {status[i]!.missing.join(', ')}</p>)}
          </div>}
          {next && !embedded && <a href={next} className="gp-or">Go to the deposit page</a>}
          {!embedded && <MessageHost />}
        </section>
      </form>
      {children}
    </GuestShell>
    {camera && <IdCamera label={camera.label} onClose={() => setCamera(null)} onCapture={(file) => { const { slot, side } = camera; setCamera(null); void addFile(slot, side, file); }} />}
  </>;
}
