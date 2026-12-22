import { useEffect } from 'react';
import { BackIcon, LeafIcon, PhoneIcon, WhatsappIcon } from '@/components/icons';
import { PeakFacts } from '@/components/FestivalStay';
import { LightsSwitch } from '@/components/LightsSwitch';
import { CONFIG, asset, basePath, phoneHref, track } from '@/lib/site';

/**
 * Landing for people looking for somewhere to stay for Poush Mela, laid out
 * as a printed festival handbill (Sourja's pick, 22 Dec 2026). Its inks live
 * in index.css under .handbill and swap at night like every guest page.
 *
 * The fair's dates, place and the Pous Utsav programme below are copied from
 * the organisers' own notices (sources listed on the page, checked 22 Dec
 * 2026). Our dates, minimum stay and price still come from the live rate plan.
 * Bengali dates count on from the notice's 23 December = 7 Poush.
 */
// shortcut: the 2026 programme is typed in; replace it when the 2027 notices are out.
const PROGRAMME: { day: string; bn: string; events: [string, string][] }[] = [
  {
    day: 'Tue 22 Dec',
    bn: '৬ পৌষ',
    events: [['9:00 pm', 'Baitalik, the evening procession, from Gour Prangan'], ['9:30 pm', 'Shehnai at Santiniketan Griha']],
  },
  {
    day: 'Wed 23 Dec',
    bn: '৭ পৌষ',
    events: [
      ['5:30 am', 'Baitalik from Gour Prangan'],
      ['6:00 am', 'Shehnai at Santiniketan Griha'],
      ['7:30 am', 'Upasana, the prayer at Chhatimtala. This opens the mela; there is no separate ceremony'],
      ['6:00 pm', 'Lamps lit at Chhatimtala and Udayan'],
    ],
  },
  {
    day: 'Thu 24 Dec',
    bn: '৮ পৌষ',
    events: [
      ['6:00 am', 'Shehnai at Santiniketan Griha'],
      ['8:30 am', 'Visva-Bharati foundation day and certificates, at Amrakunja'],
      ['3:00 pm', 'Maharshi Debendranath memorial lecture, Darshan Sadan'],
    ],
  },
  {
    day: 'Fri 25 Dec',
    bn: '৯ পৌষ',
    events: [
      ['6:00 am', 'Shehnai at Santiniketan Griha'],
      ['8:00 am', 'Remembrance for departed friends of the ashram, at Amrakunja'],
      ['Evening', 'Lamps and the Christmas service at Upasana Griha (5:30 pm in the Visva-Bharati notice, 6:00 pm on the mela website)'],
    ],
  },
];

/**
 * Mirrored in api-server/src/lib/seo.ts as FAQPage structured data; a test
 * checks every question and answer here is rendered. Change both together.
 * Answers use only the organisers' notices and figures already on the site.
 */
export const POUSH_MELA_FAQ = [
  {
    q: 'When is Poush Mela 2026?',
    a: 'From Wednesday 23 to Monday 28 December 2026, six days in all, as announced on the official mela website run by the Santiniketan Trust.',
  },
  {
    q: 'Where is Poush Mela held?',
    a: 'On the Purbapalli field in Santiniketan, also called the Melar Math, next to the central office of Visva-Bharati.',
  },
  {
    q: 'Who organises Poush Mela?',
    a: 'The Santiniketan Trust, jointly with the Karmi Parishad of Visva-Bharati. The Karmi Parishad also runs the cultural programmes on the mela stage for the first four days.',
  },
  {
    q: 'How does Poush Mela open?',
    a: 'With the Upasana, the morning prayer at Chhatimtala, at 7:30 am on 23 December (7 Poush). There is no separate opening ceremony. The evening before, the Baitalik procession leaves Gour Prangan at 9 pm.',
  },
  {
    q: 'What should we know before going?',
    a: 'It is a green mela, so plastic bags are not allowed, and no meat or alcohol is sold on the ground. Roads into Santiniketan are slow in mela week, so leave extra time.',
  },
  {
    q: 'How far is Sobuj Potro from the mela and the ashram?',
    a: 'The villa is about 6 km from Chhatimtala and Upasana Griha, one toto ride away. The caretaker can help you find a toto, and in mela week it is best to ask a day ahead.',
  },
];

const SOURCES = [
  { label: 'Pousmela 2026, the official mela website run by the Santiniketan Trust', href: 'https://pousmela.in/' },
  {
    label: 'Visva-Bharati Karmi Parishad notice on Pous Utsav, 17 December 2026',
    href: 'https://www.visvabharati.ac.in/home/wp-content/uploads/2026/12/POUSH_UTSAV.pdf',
  },
];

const WHATSAPP = `https://wa.me/918420113934?text=${encodeURIComponent(
  'Hello Raj Kuthir, we are coming to Shantiniketan for Poush Mela and have a question about staying at Sobuj Potro.',
)}`;

const ink = 'text-[var(--hb-ink)]';
const muted = 'text-[var(--hb-muted)]';
const red = 'text-[var(--hb-red)]';
const label = `text-[13px] font-bold tracking-[.06em] ${red}`;
const link = 'underline decoration-[var(--hb-red)] decoration-2 underline-offset-4';
const btn = 'inline-flex min-h-[44px] items-center gap-2 px-5 py-3 text-sm font-bold transition-transform hover:-translate-y-0.5';

export default function PoushMelaStay() {
  useEffect(() => {
    const previous = document.title;
    document.title = 'Poush Mela 2026: Dates, Venue and Where to Stay | Raj Kuthir';
    return () => {
      document.title = previous;
    };
  }, []);

  return (
    <div className={`handbill min-h-[100dvh] border-t-[12px] border-[var(--hb-red)] bg-[var(--hb-paper)] ${ink}`}>
      <header className="section-shell flex h-[70px] items-center justify-between gap-6">
        <a href={`${basePath}/`} className="flex shrink-0 items-center gap-3" data-testid="link-poush-mela-brand">
          <span className="grid h-10 w-10 place-items-center rounded-full bg-[var(--hb-ink)] text-[var(--hb-paper)]">
            <LeafIcon size="md" />
          </span>
          <span className="font-journal text-[19px] leading-none">Raj Kuthir Homestays</span>
        </a>
        <LightsSwitch className="ml-auto" />
        <a href={`${basePath}/`} className={`flex items-center gap-2 text-[13px] font-semibold ${muted} hover:underline`} data-testid="link-poush-mela-back">
          <BackIcon /> Back to the stay
        </a>
      </header>

      <main className="section-shell">
        <nav aria-label="Breadcrumb" className="border-t-2 border-[var(--hb-rule)] pt-3">
          <ol className={`flex flex-wrap items-center gap-2 text-[13px] ${muted}`}>
            <li><a href={`${basePath}/`} className="hover:underline" data-testid="link-poush-mela-crumb-home">Home</a></li>
            <li aria-hidden="true">/</li>
            <li aria-current="page" className={ink}>Poush Mela stay</li>
          </ol>
        </nav>

        <section aria-labelledby="poush-mela-title" className="border-b-[6px] border-double border-[var(--hb-rule)] pb-8 pt-6 md:pb-10">
          <div className="grid items-end gap-4 lg:grid-cols-[auto_1fr] lg:gap-12">
            <p lang="bn" className={`hb-stamp font-bangla text-[clamp(5.2rem,15vw,11rem)] leading-[.9] ${red}`}>পৌষ মেলা</p>
            <div className="hb-rise lg:text-right">
              <h1 id="poush-mela-title" className="font-journal text-[clamp(2rem,4vw,3.25rem)] font-semibold leading-[1.02]">
                Poush Mela 2026
              </h1>
              <p className={`mt-3 text-[15px] font-semibold tracking-[.04em] ${muted}`}>
                23 to 28 December · Purbapalli field, Santiniketan
              </p>
            </div>
          </div>
          <div className="mt-8 grid gap-6 md:grid-cols-[minmax(0,1.4fr)_auto] md:items-end">
            <p className="max-w-[640px] text-lg leading-8">
              Poush Mela is Shantiniketan&rsquo;s winter fair, held on the Purbapalli field by the Santiniketan Trust with
              Visva-Bharati. Sobuj Potro is a private two-bedroom villa in Bolpur: in the busiest week of the year, you get a
              whole house to come back to, not a room.
            </p>
            <p className="flex flex-wrap gap-3">
              <a
                href={`${basePath}/#availability`}
                onClick={() => track('check_availability', { placement: 'poush-mela-intro' })}
                className={`${btn} bg-[var(--hb-red)] text-white`}
                data-testid="link-poush-mela-intro-book"
              >
                Check mela-week dates
              </a>
            </p>
          </div>
        </section>

        <dl className="grid border-b-2 border-[var(--hb-rule)] md:grid-cols-3" data-testid="poush-mela-2026">
          <div className="border-b border-[var(--hb-soft)] py-6 md:border-b-0 md:border-r md:pr-6">
            <dt className={label}>THE MELA</dt>
            <dd className="mt-2">
              Wed 23 to Mon 28 December 2026. It opens with the Upasana at Chhatimtala, 7:30 am on 23 December
              (<span lang="bn" className="font-bangla">৭ পৌষ</span>).
            </dd>
          </div>
          <div className="border-b border-[var(--hb-soft)] py-6 md:border-b-0 md:border-r md:px-6">
            <dt className={label}>WHERE</dt>
            <dd className="mt-2">
              Purbapalli field, the Melar Math, next to Visva-Bharati&rsquo;s central office.{' '}
              <a
                href="https://www.google.com/maps/search/?api=1&query=Poush+Mela+Grounds+Santiniketan"
                target="_blank"
                rel="noreferrer"
                className={link}
                data-testid="link-poush-mela-map"
              >
                Open in Google Maps
              </a>
            </dd>
          </div>
          <div className="py-6 md:pl-6">
            <dt className={label}>ON THE GROUND</dt>
            <dd className="mt-2">
              A green mela: no plastic bags, and no meat or alcohol is sold. Cultural programmes all day on the mela stage for
              the first four days: Baul and folk music, crafts and food.
            </dd>
          </div>
        </dl>

        <section aria-labelledby="poush-mela-stay" className="my-12 grid bg-[var(--hb-box)] text-[var(--hb-box-ink)] md:my-16 lg:grid-cols-[1.1fr_1fr]">
          <div className="relative min-h-[260px] overflow-hidden lg:min-h-[420px]">
            <img
              src={asset('hero-day-v3.jpg')}
              alt="Sobuj Potro, the villa at Raj Kuthir Homestays in Bolpur, by day"
              width={1536}
              height={928}
              loading="eager"
              decoding="async"
              className="hero-photo hero-photo--day absolute inset-0 h-full w-full object-cover"
            />
            <img
              src={asset('hero-night-v3.jpg')}
              alt="Sobuj Potro, the villa at Raj Kuthir Homestays, with its lamps lit at night"
              width={1536}
              height={928}
              loading="eager"
              decoding="async"
              className="hero-photo hero-photo--night absolute inset-0 h-full w-full object-cover"
            />
          </div>
          <div className="p-7 md:p-11">
            <p className={label}>WHERE TO STAY</p>
            <h2 id="poush-mela-stay" className="mt-3 font-journal text-[clamp(2rem,3.4vw,2.9rem)] font-semibold leading-[1.04]">
              Go to the mela. Come back to a whole house.
            </h2>
            <p className="mt-4 max-w-[440px] opacity-80">
              Sobuj Potro is let as one villa: two air-conditioned bedrooms, a living room, a garden and parking. It is about
              6 km from Chhatimtala, one toto ride. Book direct: no platform fee, and the host confirms.
            </p>
            <p className="mt-7 flex flex-wrap gap-3">
              <a
                href={`${basePath}/#availability`}
                onClick={() => track('check_availability', { placement: 'poush-mela' })}
                className={`${btn} bg-[var(--hb-red)] text-white`}
                data-testid="link-poush-mela-book"
              >
                Check mela-week dates
              </a>
              <a
                href={WHATSAPP}
                target="_blank"
                rel="noreferrer"
                onClick={() => track('whatsapp_click', { placement: 'poush-mela' })}
                className={`${btn} border-[1.5px] border-current`}
                data-testid="link-poush-mela-whatsapp"
              >
                <WhatsappIcon /> WhatsApp
              </a>
              <a href={phoneHref(CONFIG.hostPhone)} className={`${btn} border-[1.5px] border-current`} data-testid="link-poush-mela-call">
                <PhoneIcon /> Call the host
              </a>
            </p>
          </div>
        </section>

        <section aria-labelledby="poush-mela-dates" className="border-t-2 border-[var(--hb-rule)] pb-12 pt-6">
          <h2 id="poush-mela-dates" className={label}>OUR DATES, MINIMUM STAY AND THE RATE</h2>
          <div className="mt-6 max-w-[900px] [&_dd]:text-[var(--hb-ink)] [&_dt]:text-[var(--hb-muted)]">
            <PeakFacts peakId="poush-mela" festival="Poush Mela" />
          </div>
          <p className={`mt-6 max-w-[640px] text-sm leading-6 ${muted}`}>
            The same figures the availability calendar and the booking form use. Festival weeks fill first, and the whole villa
            is let to one party, so there is only ever one booking for these nights.
          </p>
        </section>

        <section aria-labelledby="poush-mela-programme" className="border-t-2 border-[var(--hb-rule)] pb-12 pt-6">
          <h2 id="poush-mela-programme" className={label}>POUS UTSAV IN THE ASHRAM</h2>
          <ol className="mt-6 grid border-[var(--hb-soft)] md:grid-cols-2 xl:grid-cols-4 xl:border-l">
            {PROGRAMME.map(({ day, bn, events }) => (
              <li key={day} className="hb-col border-b border-[var(--hb-soft)] py-5 xl:border-b-0 xl:border-r xl:px-5 xl:py-0">
                <p lang="bn" className={`font-bangla text-[28px] leading-tight ${red}`}>{bn}</p>
                <p className="font-journal text-[22px] font-semibold">{day}</p>
                <ul className="mt-3">
                  {events.map(([time, what]) => (
                    <li key={time + what} className="border-t border-dotted border-[var(--hb-soft)] py-2.5 text-[15px] leading-6">
                      <span className="block text-[13px] font-bold tabular-nums">{time}</span>
                      {what}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
          <p className="mt-6 inline-block border-[1.5px] border-[var(--hb-rule)] px-4 py-3 text-[15px] leading-6">
            Roads into Santiniketan are slow in mela week, so leave extra time. The house is about 6 km from Chhatimtala and
            Upasana Griha; the caretaker can help you find a toto, best a day ahead.
          </p>
        </section>

        <section aria-labelledby="poush-mela-house" className="border-t-2 border-[var(--hb-rule)] pb-12 pt-6">
          <h2 id="poush-mela-house" className={label}>A WHOLE HOUSE IN THE BUSIEST WEEK</h2>
          <div className="mt-6 grid gap-3 sm:grid-cols-[1.6fr_1fr]">
            <img
              src={asset('terrace-evening.jpg')}
              alt="The terrace at Sobuj Potro in the evening, with string lights and a swing chair"
              width={1536}
              height={864}
              loading="lazy"
              decoding="async"
              className="h-full max-h-[420px] w-full object-cover"
            />
            <img
              src={asset('ig/2026-10-12-walk-a.jpg')}
              alt="The thatched gazebo in the villa garden, its pillars painted with Santhal murals"
              width={1080}
              height={1350}
              loading="lazy"
              decoding="async"
              className="h-full max-h-[420px] w-full object-cover"
            />
          </div>
          <div className="mt-6 grid gap-6 md:grid-cols-2">
            <p className="text-[15px] leading-7">
              When the town is at its fullest, nobody else is in the next room and there is no queue at a front desk. Check-in
              is from 12:00 and check-out by 11:00. Totos are the easiest way to the crowds; local cars can be arranged, and Ola
              and Uber run here too, subject to availability.
            </p>
            <p className="flex flex-wrap content-start gap-x-6 gap-y-3 text-[13px] font-semibold">
              <a href={`${basePath}/`} className={link} data-testid="link-poush-mela-home">The villa in Shantiniketan</a>
              <a href={`${basePath}/places-to-visit-in-shantiniketan`} className={link} data-testid="link-poush-mela-places">Places to visit</a>
              <a href={`${basePath}/rates`} className={link} data-testid="link-poush-mela-rates">Rates and tariff</a>
              <a href={`${basePath}/pet-friendly-homestay-shantiniketan`} className={link} data-testid="link-poush-mela-pet">Staying with a pet</a>
              <a href={`${basePath}/house-rules`} className={link} data-testid="link-poush-mela-rules">House rules</a>
            </p>
          </div>
        </section>

        <section aria-labelledby="poush-mela-faq" className="border-t-2 border-[var(--hb-rule)] pb-12 pt-6">
          <h2 id="poush-mela-faq" className={label}>POUSH MELA QUESTIONS</h2>
          <dl className="mt-6 gap-12 md:columns-2">
            {POUSH_MELA_FAQ.map((item) => (
              <div key={item.q} className="mb-7 break-inside-avoid">
                <dt className="font-journal text-[20px] font-semibold leading-snug">{item.q}</dt>
                <dd className={`mt-1.5 text-[15px] leading-7 ${muted}`}>{item.a}</dd>
              </div>
            ))}
          </dl>
        </section>

        <div className={`border-t-2 border-[var(--hb-rule)] py-6 text-sm leading-6 ${muted}`}>
          <p>
            Checked on 22 December 2026 against the organisers&rsquo; own notices. Times can change on the day, and their word
            comes first:
          </p>
          <ul className="mt-2 space-y-1">
            {SOURCES.map((source) => (
              <li key={source.href}>
                <a href={source.href} target="_blank" rel="noreferrer" className={link}>{source.label}</a>
              </li>
            ))}
          </ul>
        </div>
      </main>

      <footer className="border-t-[6px] border-double border-[var(--hb-rule)]">
        <div className={`section-shell flex flex-col justify-between gap-6 py-10 text-sm sm:flex-row ${muted}`}>
          <div>
            <p className={`font-journal text-2xl ${ink}`}>Raj Kuthir Homestays</p>
            <p className="mt-2 max-w-[420px]">Sobuj Potro, a private two-bedroom villa with a garden in Bolpur / Shantiniketan.</p>
          </div>
          <div className="flex flex-col gap-2 sm:text-right">
            <a href={`${basePath}/`} className="hover:underline">The stay</a>
            <a href={`${basePath}/basanta-utsav-stay-shantiniketan`} className="hover:underline">Basanta Utsav stay</a>
            <a href={`${basePath}/places-to-visit-in-shantiniketan`} className="hover:underline">Places to visit</a>
            <a href={`${basePath}/gallery`} className="hover:underline">Photos</a>
            <a href={`${basePath}/rates`} className="hover:underline">Rates</a>
          </div>
        </div>
      </footer>
    </div>
  );
}
