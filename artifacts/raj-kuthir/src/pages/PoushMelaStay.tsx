import { FestivalStay } from '@/components/FestivalStay';

/**
 * Landing for people looking for somewhere to stay for Poush Mela.
 *
 * The fair's dates, place and the Pous Utsav programme below are copied from
 * the organisers' own notices (sources listed on the page, checked 21 Dec
 * 2026). Our dates, minimum stay and price still come from the live rate plan.
 */
// shortcut: the 2026 programme is typed in; replace it when the 2027 notices are out.
const PROGRAMME: { day: string; events: string[] }[] = [
  {
    day: 'Tue 22 Dec',
    events: ['9:00 pm · Baitalik, the evening procession, from Gour Prangan', '9:30 pm · Shehnai at Santiniketan Griha'],
  },
  {
    day: 'Wed 23 Dec · 7 Poush',
    events: [
      '5:30 am · Baitalik from Gour Prangan',
      '6:00 am · Shehnai at Santiniketan Griha',
      '7:30 am · Upasana, the prayer at Chhatimtala. This opens the mela; there is no separate ceremony',
      '6:00 pm · Lamps lit at Chhatimtala and Udayan',
    ],
  },
  {
    day: 'Thu 24 Dec',
    events: [
      '6:00 am · Shehnai at Santiniketan Griha',
      '8:30 am · Visva-Bharati foundation day and certificates, at Amrakunja',
      '3:00 pm · Maharshi Debendranath memorial lecture, Darshan Sadan',
    ],
  },
  {
    day: 'Fri 25 Dec',
    events: [
      '6:00 am · Shehnai at Santiniketan Griha',
      '8:00 am · Remembrance for departed friends of the ashram, at Amrakunja',
      'Evening · Lamps and the Christmas service at Upasana Griha (5:30 pm in the Visva-Bharati notice, 6:00 pm on the mela website)',
    ],
  },
];

const SOURCES = [
  { label: 'Pousmela 2026, the official mela website run by the Santiniketan Trust', href: 'https://pousmela.in/' },
  {
    label: 'Visva-Bharati Karmi Parishad notice on Pous Utsav, 17 December 2026',
    href: 'https://www.visvabharati.ac.in/home/wp-content/uploads/2026/12/POUSH_UTSAV.pdf',
  },
];

export default function PoushMelaStay() {
  const link = 'underline decoration-accent decoration-2 underline-offset-4';
  return (
    <FestivalStay
      slug="poush-mela"
      festival="Poush Mela"
      peakId="poush-mela"
      documentTitle="Stay for Poush Mela in Santiniketan | Raj Kuthir"
      breadcrumb="Poush Mela stay"
      heading={<>A stay for<br /><em>Poush Mela.</em></>}
      intro={
        <>
          <p>
            Poush Mela is Shantiniketan&rsquo;s winter fair, held on the Purbapalli field by the
            Santiniketan Trust with Visva-Bharati. In 2026 it runs for six days, from
            23 to 28 December.
          </p>
          <p className="text-sm leading-6 text-muted-foreground">
            Sobuj Potro is a private two-bedroom villa in Bolpur. In the busiest week of
            the year in Santiniketan, you get a whole house to come back to, not a room.
          </p>
        </>
      }
      about={{
        heading: <>Poush Mela 2026:<br /><em>dates, times, the ground.</em></>,
        body: (
          <>
            <dl className="grid gap-5 sm:grid-cols-2" data-testid="poush-mela-2026">
              <div>
                <dt className="text-[13px] text-muted-foreground">The mela</dt>
                <dd className="mt-1 text-primary">Wed 23 to Mon 28 December 2026</dd>
              </div>
              <div>
                <dt className="text-[13px] text-muted-foreground">Where</dt>
                <dd className="mt-1 text-primary">
                  Purbapalli field, the Melar Math, next to Visva-Bharati&rsquo;s central office.{' '}
                  <a href="https://www.google.com/maps/search/?api=1&query=Poush+Mela+Grounds+Santiniketan" target="_blank" rel="noreferrer" className={link} data-testid="link-poush-mela-map">
                    Open in Google Maps
                  </a>
                </dd>
              </div>
            </dl>
            <p>
              The fair opens with the morning prayer at Chhatimtala on 23 December. The Karmi
              Parishad runs cultural programmes all day on the mela&rsquo;s stage for the first four
              days. Expect Baul and folk music, craft and food stalls, and big crowds.
            </p>
            <div>
              <p className="font-journal text-2xl text-primary">Pous Utsav in the ashram</p>
              <ul className="mt-4 space-y-4">
                {PROGRAMME.map(({ day, events }) => (
                  <li key={day}>
                    <p className="text-[13px] font-medium text-primary">{day}</p>
                    <ul className="mt-1 space-y-1 text-sm leading-6">
                      {events.map((event) => <li key={event}>{event}</li>)}
                    </ul>
                  </li>
                ))}
              </ul>
            </div>
            <p className="border-l-2 border-accent/40 pl-5 text-sm leading-6">
              It is a green mela: plastic bags are not allowed, and no meat or alcohol is sold on
              the ground. Roads into Santiniketan are slow in mela week, so leave extra time. The
              house is about 6 km from Chhatimtala and Upasana Griha, one toto ride away.
            </p>
            <div className="text-sm leading-6">
              <p>
                Checked on 21 December 2026 against the organisers&rsquo; own notices. Times can change
                on the day, and their word comes first:
              </p>
              <ul className="mt-2 space-y-1">
                {SOURCES.map((source) => (
                  <li key={source.href}>
                    <a href={source.href} target="_blank" rel="noreferrer" className={link}>{source.label}</a>
                  </li>
                ))}
              </ul>
            </div>
          </>
        ),
      }}
      ctaHeading={<>Go to the mela.<br /><em>Come back to a whole house.</em></>}
    />
  );
}
