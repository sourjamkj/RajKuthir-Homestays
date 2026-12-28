import { useEffect } from 'react';
import { BackIcon, CalendarIcon, DownloadIcon, LeafIcon, PhoneIcon } from '@/components/icons';

import { CONFIG, asset, basePath, phoneHref } from '@/lib/site';
import { LightsSwitch } from '@/components/LightsSwitch';

/**
 * The house rules, published before a guest books rather than discovered on a
 * wall after they arrive.
 *
 * Two reasons this page exists in the site's own voice instead of as a link to
 * the printed poster:
 *
 *  - Rules a guest could read before booking are far easier to stand behind in
 *    an OTA dispute than rules first seen at check-in.
 *  - The printed poster is written for someone already standing in the house.
 *    The same content in red penalty boxes, on a page whose job is to persuade
 *    somebody to come, reads as a warning notice. Same substance, calmer voice.
 *
 * The PDF is still linked at the bottom for anyone who wants the printed sheet.
 */

const HOUSE_RULES_PDF = 'raj-kuthir-house-rules.pdf';

const sections = [
  {
    title: 'Arriving and leaving',
    lines: [
      'Check-in from 12:00 PM, check-out by 11:00 AM.',
      'A valid photo ID is required for every adult staying. This is a legal requirement for homestays, not a formality.',
      'The main gate is open 24 hours, so you can come and go during your stay.',
      'Need to arrive early or leave late? Just ask beforehand and we will accommodate it where we can.',
    ],
  },
  {
    title: 'Who is staying',
    lines: [
      'The number of guests should match what you booked, so the caretaker can prepare the house properly.',
      'Bringing more people is fine, whatever the number. Please tell us first rather than at the door, and we add them to your booking.',
    ],
  },
  {
    title: 'Your pets',
    lines: [
      'Pets are genuinely welcome here, not tolerated. Tell us who is coming so we can get the house ready.',
      'We only ask that they stay off the furniture and linen, and that you clean up after them, the same things you would do at home.',
      'They are welcome on the roof and the front porch inside the gate too. Please do not leave them alone in the villa, and use a leash in outdoor public places.',
    ],
  },
  {
    title: 'Smoking',
    lines: [
      'Smoking is allowed. Ashtrays are provided in the patio and garden.',
      'Please use them rather than the floor, furniture, railings or the grass mat. Burn marks are the one thing that does not come out.',
    ],
  },
  {
    title: 'Music and celebrations',
    lines: [
      'Celebrate. The speakers, the lights and the garden are yours for the stay.',
      'Please bring the volume down after 10 PM. The bungalows here sit close together and sound carries further at night than it feels like it does.',
    ],
  },
  {
    title: 'Leaving it as you found it',
    lines: [
      'Switch off fans, lights, AC and the all-outs when you head out for the day.',
      'Leave the patio, kitchen and common areas reasonably tidy. Nobody expects spotless, just not a clean-up job.',
    ],
  },
  {
    title: 'Heaters and heavy appliances',
    lines: [
      'A room heater is available at ₹400 per day.',
      'Please use the geysers, induction, microwave, fridge, AC and room heaters in moderation, and avoid running several at once. Prolonged or simultaneous use of these heavy (16A) appliances can cause serious electrical damage, which attracts a heavy penalty.',
    ],
  },
];

/**
 * The printed poster's penalty grid, kept complete and unrounded. It reads as a
 * warning on the wall; here it is framed as what it actually is — the cost of
 * repair or replacement, published so nobody is surprised by a deduction.
 */
const charges = [
  { item: 'Extra guest not declared before arrival', amount: '₹1,000 per person, per night' },
  { item: 'Late check-out without prior approval', amount: '₹500 per hour' },
  { item: 'Cigarette burns: floor, furniture, railings, grass mat', amount: '₹500 – ₹2,000' },
  { item: 'Damage during a celebration', amount: 'Repair cost, minimum ₹1,000' },
  { item: 'Pet damage or soiling', amount: 'From ₹1,000' },
  { item: 'Hammock or swing, misused or overloaded', amount: '₹1,500 – ₹3,000' },
  { item: 'Patio grass mat: tears, stains, burns', amount: '₹1,000 – ₹2,000' },
  { item: 'Decorative lights pulled down or relocated', amount: '₹500 – ₹1,500' },
  { item: 'Sofa and upholstery: stains or damage', amount: '₹1,000 – ₹3,000' },
  { item: 'TV or remotes: loss or damage', amount: '₹500 – ₹5,000' },
  { item: 'All-outs, wiring and sockets', amount: 'From ₹500' },
  { item: 'Bathroom fixtures or blockage', amount: '₹1,000 – ₹3,000' },
  { item: 'Excess mess left behind', amount: '₹500' },
  { item: 'Lost key or access card', amount: '₹500 each' },
  { item: 'Room heater', amount: '₹400 per day' },
  { item: 'Electrical damage from misusing heavy (16A) appliances', amount: 'Heavy penalty, from the deposit' },
];

export default function HouseRules() {
  useEffect(() => {
    const previous = document.title;
    // Must match the server-rendered <title> in api-server/src/lib/seo.ts.
    document.title = 'House Rules | Raj Kuthir Homestays, Santiniketan';
    return () => {
      document.title = previous;
    };
  }, []);

  return (
    <div className="min-h-[100dvh] bg-background text-foreground">
      <header className="sticky top-0 z-50 border-b border-foreground/10 bg-background">
        <div className="section-shell flex h-[74px] items-center justify-between gap-6">
          <a href={`${basePath}/`} className="flex shrink-0 items-center gap-3" data-testid="link-house-rules-brand">
            <span className="grid h-10 w-10 place-items-center rounded-full bg-primary text-primary-foreground">
              <LeafIcon size="md" />
            </span>
            <span className="leading-none">
              <span className="block font-mono-ui text-xs font-medium tracking-[.18em] text-muted-foreground">RAJ KUTHIR</span>
              <span className="font-journal text-[19px] text-primary">Homestays</span>
            </span>
          </a>
          <LightsSwitch className="ml-auto" />
          <a
            href={`${basePath}/`}
            className="flex items-center gap-2 text-[13px] font-medium text-muted-foreground transition-colors hover:text-primary"
            data-testid="link-house-rules-back"
          >
            <BackIcon /> Back to the stay
          </a>
        </div>
      </header>

      <main>
        <section className="section-shell pb-16 pt-16 md:pb-20 md:pt-24">
          <h1 className="max-w-[760px] font-journal text-[clamp(2.9rem,7vw,5.5rem)] leading-[.92] tracking-[-.03em] text-primary">
            House rules,<br /><em className="text-accent">plainly put.</em>
          </h1>
          <p className="mt-8 max-w-[600px] text-[15px] leading-7 text-muted-foreground md:text-[17px]">
            Raj Kuthir is a home, not a hotel, so a few things are worth saying before you arrive. Read it once
            and you will know exactly where you stand.
          </p>

          <div className="mt-10 max-w-[680px] rounded-[1.4rem] border-l-4 border-accent bg-card px-7 py-6">
            <p className="text-[15px] leading-7 text-primary">
              We keep things <strong>relaxed and welcoming</strong>: smoke, celebrate, bring your pets. In
              return we only ask that you treat the house and its things with care.
            </p>
          </div>
        </section>

        <section className="section-shell pb-20">
          <div className="grid gap-4 md:grid-cols-2 md:gap-5">
            {sections.map(({ title, lines }) => (
              <div
                key={title}
                className="rounded-[1.4rem] border border-border bg-card p-7"
                data-testid={`rule-${title.toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-|-$/g, '')}`}
              >
                <p className="mt-6 font-journal text-3xl text-primary">{title}</p>
                <div className="mt-4 space-y-3">
                  {lines.map((line) => (
                    <p key={line} className="text-sm leading-6 text-muted-foreground">{line}</p>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="on-dark bg-primary py-20 text-primary-foreground md:py-24" aria-labelledby="neighbours-title">
          <div className="section-shell grid gap-10 lg:grid-cols-[.8fr_1.2fr] lg:gap-20">
            <div>
              <h2 id="neighbours-title" className="font-journal text-4xl leading-[.96] md:text-6xl">
                Our<br />neighbours.
              </h2>
            </div>
            <div className="max-w-[620px]">
              <p className="text-lg leading-8 md:text-xl md:leading-9">
                Raj Kuthir sits among other private bungalows whose owners live here. Everything else on this page
                has room for a conversation. This one does not.
              </p>
              <p className="mt-6 text-sm leading-7 text-primary-foreground/70">
                A complaint from a neighbouring owner can end a stay: a penalty, immediate eviction, or both,
                without a refund. It has never had to happen, and keeping the noise down after 10 PM is very nearly
                the whole of it.
              </p>
            </div>
          </div>
        </section>

        <section className="section-shell py-20 md:py-24" aria-labelledby="charges-title">
          <div className="flex flex-col justify-between gap-8 md:flex-row md:items-end">
            <div>
              <h2 id="charges-title" className="font-journal text-4xl leading-[.96] text-primary md:text-6xl">
                If something<br /><em>gets damaged.</em>
              </h2>
            </div>
            <p className="max-w-[330px] text-sm leading-6 text-muted-foreground">
              The house is checked before check-out. These are the repair and replacement costs, published so a
              deduction is never a shock, not because we expect to use them.
              <strong className="mt-3 block text-primary" data-testid="text-house-rules-deposit">
                Refundable security deposit: ₹2,500, paid online before check-in and refunded after check-out and the villa check, less any
                damage charges.
              </strong>
            </p>
          </div>

          {/* The table scrolls inside its own box on a phone rather than pushing
              the page sideways. */}
          <div className="mt-12 overflow-x-auto rounded-[1.4rem] border border-border bg-card">
            <table className="w-full min-w-[520px] border-collapse text-left">
              <caption className="sr-only">Repair and replacement charges at Raj Kuthir Homestays</caption>
              <thead>
                <tr className="border-b border-border">
                  <th scope="col" className="px-7 py-5 text-[13px] text-muted-foreground">What</th>
                  <th scope="col" className="px-7 py-5 text-right text-[13px] text-muted-foreground">Charge</th>
                </tr>
              </thead>
              <tbody>
                {charges.map(({ item, amount }) => (
                  <tr key={item} className="border-b border-border last:border-b-0">
                    <td className="px-7 py-5 text-sm leading-6 text-primary">{item}</td>
                    <td className="whitespace-nowrap px-7 py-5 text-right text-sm font-bold text-accent">{amount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <p className="mt-6 max-w-[640px] text-xs leading-6 text-muted-foreground">
            Ranges reflect the difference between something that can be cleaned or repaired and something that has
            to be replaced. Where a repair costs less than the figure shown, we charge the repair.
          </p>
        </section>

        <section className="border-t border-border bg-card py-20 md:py-24">
          <div className="section-shell grid gap-10 lg:grid-cols-[1.1fr_.9fr] lg:gap-20">
            <div>
              <h2 className="font-journal text-4xl leading-[.96] text-primary md:text-5xl">
                Questions about any of this?
              </h2>
              <p className="mt-6 max-w-[500px] text-[15px] leading-7 text-muted-foreground">
                Ask before you book rather than wonder. Staying with us means these rules apply, so it is worth a
                two-minute call if anything here would be awkward for your group.
              </p>
              <div className="mt-9 flex flex-wrap gap-3">
                <a
                  href={phoneHref(CONFIG.hostPhone)}
                  className="flex items-center gap-2 rounded-full bg-primary px-6 py-4 text-sm font-semibold text-primary-foreground transition-transform hover:-translate-y-0.5"
                  data-testid="link-house-rules-call"
                >
                  <PhoneIcon /> Call the host
                </a>
                <a
                  href={`${basePath}/#availability`}
                  className="flex items-center gap-2 rounded-full border border-border px-6 py-4 text-sm font-semibold text-primary transition-colors hover:border-primary"
                  data-testid="link-house-rules-enquire"
                >
                  <CalendarIcon /> Book your stay
                </a>
              </div>
            </div>

            <div className="rounded-[1.4rem] border border-border bg-background p-8">
              <p className="font-journal text-3xl leading-tight text-primary">The printed sheet.</p>
              <p className="mt-4 text-sm leading-6 text-muted-foreground">
                The same rules as a one-page PDF, the copy that hangs in the house.
              </p>
              <a
                href={asset(HOUSE_RULES_PDF)}
                download
                className="mt-7 inline-flex items-center gap-2 rounded-full bg-secondary px-6 py-4 text-sm font-semibold text-primary transition-transform hover:-translate-y-0.5"
                data-testid="link-house-rules-pdf"
              >
                <DownloadIcon /> Download the PDF
              </a>
            </div>
          </div>
        </section>
      </main>

      <footer className="on-dark bg-forest py-14 text-footer-ink">
        <div className="section-shell flex flex-col justify-between gap-6 sm:flex-row sm:items-center">
          <div>
            <p className="font-journal text-2xl">Raj Kuthir Homestays</p>
            <p className="mt-2 text-sm text-footer-ink/60">
              By staying with us, you agree to these house rules. Thank you for caring for our home.
            </p>
          </div>
          <div className="flex flex-col gap-2 text-sm text-footer-ink/70 sm:text-right">
            <a href={phoneHref(CONFIG.hostPhone)} className="hover:text-sand">Host · {CONFIG.hostPhone}</a>
            <a href={phoneHref(CONFIG.caretakerPhone)} className="hover:text-sand">Caretaker · {CONFIG.caretakerPhone}</a>
            <a href={`${basePath}/pet-friendly-homestay-shantiniketan`} className="hover:text-sand">Staying with a pet</a>
            <a href={`${basePath}/rates`} className="hover:text-sand">Rates</a>
            <a href={`${basePath}/`} className="hover:text-sand">Back to the stay</a>
          </div>
        </div>
      </footer>
    </div>
  );
}
