import type { IgEvent } from "./ig-rules";
import { listPublicBlocks } from "./calendar-repo";
import { listCoupons } from "./coupons-repo";
import { enquiryViews } from "./enquiry-view";
import { listEnquiries } from "./enquiries-repo";
import { getPeaks } from "./rates-repo";
import { codeHolds, creatorDateAsk, creatorDatesReply, type NightRange } from "./collab-dates-rules";

/**
 * Answers a creator who accepted the host's offer and asks about dates (see collab-dates-rules.ts).
 * Null when the message isn't about dates, or when the calendar can't be read: then Hermes answers as before.
 */
import { collabBookingSteps } from "./collab-booking-rules";
import { collabCeilings } from "./owner-settings-state";

export async function answerCreatorDates(events: IgEvent[], nights: number, todayIso: string, code: string | null = null): Promise<{ reply: string; note: string } | null> {
  const ask = creatorDateAsk(events, todayIso);
  if (!ask) return null;
  try {
    const [blocks, views, peaks, codes] = await Promise.all([listPublicBlocks(), listEnquiries().then(enquiryViews), getPeaks(), listCoupons()]);
    const held: NightRange[] = [
      ...views.filter((v) => v.hold.state === "held" && v.checkIn && v.checkOut).map((v) => ({ startDate: v.checkIn!, endDate: v.checkOut! })),
      ...codeHolds(codes),
    ];
    const cal = { taken: blocks, peaks: peaks.map((p) => ({ startDate: p.startDate, endDate: p.endDate, label: p.label })), held };
    const { reply: dates, askedFree } = creatorDatesReply({ nights, asked: ask.asked, todayIso, cal, code });
    const ceilings = collabCeilings();
    const steps = collabBookingSteps({ channel: "instagram", code, free: true, minNights: nights, maxNights: null, maxGuests: ceilings.maxGuests, weekdaysOnly: ceilings.weekdaysOnly });
    const reply = `${dates}\n\n${steps}`;
    const asked = ask.asked ? `${ask.asked.from} to ${ask.asked.to ?? "?"}` : "no dates named";
    return { reply, note: `answered dates (${asked}, ${askedFree === null ? "options only" : askedFree ? "free" : "not free"})` };
  } catch {
    return null;
  }
}
