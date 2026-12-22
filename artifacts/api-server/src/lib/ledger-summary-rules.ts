/**
 * The books, rolled up for the Earnings dashboard (owner, 22 Dec 2026: "take into account all the incomes and
 * expenditures/commissions and update my dashboard"). Pure: ledger-repo.ts reads the rows and calls this.
 *
 * - Cancelled stays and the owner's test stays count for nothing.
 * - Airbnb and MakeMyTrip guests pay the channel the whole total, so whatever did not reach us (gross - received)
 *   is the channel's fees, GST and TDS, even where the mail only gave part of it as commission.
 * - Revenue is every booked stay; `upcomingPaise` is the part of it whose stay has not ended yet.
 * - Security deposits are the guest's money and stay out; only a damage deduction kept from one is income.
 * - Possible duplicates and unpaid balances are listed for the owner, never dropped or changed here.
 */

export type LedgerSource = "manual" | "direct" | "bookingCom" | "airbnb" | "makeMyTrip";

export type LedgerBooking = {
  id: string;
  reference: string | null;
  source: LedgerSource;
  status: string;
  guestName: string | null;
  guestPhone: string | null;
  checkIn: string;
  checkOut: string;
  grossPaise: number | null;
  commissionPaise: number | null;
  taxPaise: number | null;
  receivedPaise: number | null;
};

export type MonthlySummary = {
  month: string;
  grossPaise: number;
  commissionPaise: number;
  taxPaise: number;
  receivedPaise: number;
  expensePaise: number;
  damagePaise: number;
  netPaise: number;
  nights: number;
  bookingCount: number;
};

export type StayCheck = { reference: string | null; guestName: string | null; checkIn: string; amountPaise: number };

export type LedgerSummary = {
  months: MonthlySummary[];
  bySource: Array<{ source: LedgerSource; grossPaise: number; bookingCount: number; nights: number }>;
  totals: {
    grossPaise: number;
    commissionPaise: number;
    taxPaise: number;
    expensePaise: number;
    damagePaise: number;
    netPaise: number;
    bookingCount: number;
    awaitingAmount: number;
    upcomingPaise: number;
    outstandingPaise: number;
  };
  checks: {
    /** Direct stays that have ended with part of the price not recorded as received. */
    outstanding: StayCheck[];
    /** Booking.com stays with an amount but no commission: their fee is missing from every figure. */
    missingCommission: StayCheck[];
    /** Two live bookings for the same guest over the same nights; both are counted until one is cancelled. */
    duplicates: Array<{ references: Array<string | null>; guestName: string | null; checkIn: string; grossPaise: number }>;
  };
};

const PAY_CHANNEL = new Set<LedgerSource>(["airbnb", "makeMyTrip"]);
const OWN_SALE = new Set<LedgerSource>(["direct", "manual"]);

function nightsBetween(checkIn: string, checkOut: string): number {
  const start = Date.parse(`${checkIn}T00:00:00Z`);
  const end = Date.parse(`${checkOut}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  return Math.round((end - start) / 86_400_000);
}

/** The channel's cut: the recorded commission, or the whole gap to what reached us when that is larger. */
export function channelFeePaise(b: LedgerBooking): number {
  const recorded = b.commissionPaise ?? 0;
  if (!PAY_CHANNEL.has(b.source) || b.grossPaise === null || !b.receivedPaise) return recorded;
  return Math.max(recorded, b.grossPaise - b.receivedPaise - (b.taxPaise ?? 0));
}

function nameTokens(name: string | null): Set<string> {
  const words = (name ?? "").toLowerCase().normalize("NFKD").replace(/[^\p{L}]+/gu, " ").trim().split(" ");
  return new Set(words.filter((w) => w.length > 1));
}

function samePerson(a: LedgerBooking, b: LedgerBooking): boolean {
  const pa = (a.guestPhone ?? "").replace(/\D/g, "").slice(-10);
  const pb = (b.guestPhone ?? "").replace(/\D/g, "").slice(-10);
  if (pa.length === 10 && pb.length === 10) return pa === pb;
  const [small, big] = [nameTokens(a.guestName), nameTokens(b.guestName)].sort((x, y) => x.size - y.size);
  // "Rajib Barua" and "Rajib Barua MMTBlack", "Reetuparna Bhattacharjee" and "Bhattacharjee Reetuparna".
  return small!.size >= 2 && [...small!].every((word) => big!.has(word));
}

export function possibleDuplicates(stays: LedgerBooking[]): LedgerSummary["checks"]["duplicates"] {
  const found: LedgerSummary["checks"]["duplicates"] = [];
  const sorted = [...stays].sort((a, b) => a.checkIn.localeCompare(b.checkIn));
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length && sorted[j]!.checkIn < sorted[i]!.checkOut; j++) {
      const [a, b] = [sorted[i]!, sorted[j]!];
      if (!samePerson(a, b)) continue;
      found.push({
        references: [a.reference, b.reference],
        guestName: a.guestName ?? b.guestName,
        checkIn: a.checkIn,
        grossPaise: Math.min(a.grossPaise ?? 0, b.grossPaise ?? 0),
      });
    }
  }
  return found;
}

export function summariseLedger(input: {
  bookings: LedgerBooking[];
  expenses: Array<{ spentOn: string; amountPaise: number }>;
  /** Damage kept from security deposits, dated by when the refund was made. */
  deductions: Array<{ on: string; amountPaise: number }>;
  testStayIds: ReadonlySet<string>;
  /** YYYY-MM-DD in India. */
  today: string;
}): LedgerSummary {
  const months = new Map<string, MonthlySummary>();
  const bySource = new Map<LedgerSource, LedgerSummary["bySource"][number]>();
  const month = (key: string) => {
    let entry = months.get(key);
    if (!entry) {
      entry = { month: key, grossPaise: 0, commissionPaise: 0, taxPaise: 0, receivedPaise: 0, expensePaise: 0, damagePaise: 0, netPaise: 0, nights: 0, bookingCount: 0 };
      months.set(key, entry);
    }
    return entry;
  };
  const totals: LedgerSummary["totals"] = {
    grossPaise: 0, commissionPaise: 0, taxPaise: 0, expensePaise: 0, damagePaise: 0, netPaise: 0,
    bookingCount: 0, awaitingAmount: 0, upcomingPaise: 0, outstandingPaise: 0,
  };
  const checks: LedgerSummary["checks"] = { outstanding: [], missingCommission: [], duplicates: [] };

  const stays = input.bookings.filter((b) => b.status !== "cancelled" && !input.testStayIds.has(b.id));
  for (const b of stays) {
    const entry = month(b.checkIn.slice(0, 7));
    const nights = nightsBetween(b.checkIn, b.checkOut);
    const gross = b.grossPaise ?? 0;
    const fee = channelFeePaise(b);
    const tax = b.taxPaise ?? 0;

    entry.grossPaise += gross;
    entry.commissionPaise += fee;
    entry.taxPaise += tax;
    entry.receivedPaise += b.receivedPaise ?? 0;
    entry.nights += nights;
    entry.bookingCount += 1;

    const source = bySource.get(b.source) ?? { source: b.source, grossPaise: 0, bookingCount: 0, nights: 0 };
    source.grossPaise += gross;
    source.bookingCount += 1;
    source.nights += nights;
    bySource.set(b.source, source);

    totals.grossPaise += gross;
    totals.commissionPaise += fee;
    totals.taxPaise += tax;
    totals.bookingCount += 1;
    if (b.grossPaise === null) totals.awaitingAmount += 1;
    if (b.checkOut > input.today) totals.upcomingPaise += gross;

    const check = { reference: b.reference, guestName: b.guestName, checkIn: b.checkIn };
    const owed = gross - (b.receivedPaise ?? 0);
    if (OWN_SALE.has(b.source) && b.checkOut <= input.today && owed > 0) {
      totals.outstandingPaise += owed;
      checks.outstanding.push({ ...check, amountPaise: owed });
    }
    if (b.source === "bookingCom" && b.grossPaise !== null && b.commissionPaise === null) {
      checks.missingCommission.push({ ...check, amountPaise: b.grossPaise });
    }
  }

  for (const e of input.expenses) {
    month(e.spentOn.slice(0, 7)).expensePaise += e.amountPaise;
    totals.expensePaise += e.amountPaise;
  }
  for (const d of input.deductions) {
    month(d.on.slice(0, 7)).damagePaise += d.amountPaise;
    totals.damagePaise += d.amountPaise;
  }

  const net = (m: { grossPaise: number; commissionPaise: number; taxPaise: number; expensePaise: number; damagePaise: number }) =>
    m.grossPaise - m.commissionPaise - m.taxPaise - m.expensePaise + m.damagePaise;
  for (const entry of months.values()) entry.netPaise = net(entry);
  totals.netPaise = net(totals);
  checks.duplicates = possibleDuplicates(stays);

  return {
    months: [...months.values()].sort((a, b) => b.month.localeCompare(a.month)),
    bySource: [...bySource.values()].sort((a, b) => b.grossPaise - a.grossPaise),
    totals,
    checks,
  };
}
