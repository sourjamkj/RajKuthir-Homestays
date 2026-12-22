/**
 * The glowing Poush Mela link on every public page (owner, 22 Dec 2026: "a flashing hyperlink for
 * festive page… just for Poush Mela season"). Shown until the mela's last day ends in India, and never
 * on the mela page itself or on a guest's or the owner's private pages.
 */
// shortcut: the 2026 season is typed in; move it with the Poush Mela page's dates each year.
export const MELA_LINK_UNTIL = Date.parse('2026-12-29T00:00:00+05:30');
export const MELA_PATH = '/poush-mela-stay-shantiniketan';

const PRIVATE = /^\/(admin|sign-in|welcome|order|pre-arrival|management-documents|pay|offer|invoice|feedback|deposit|arrive)(\/|$)/;

export function melaLinkShown(path: string, now: number): boolean {
  if (now >= MELA_LINK_UNTIL) return false;
  if (path === MELA_PATH || PRIVATE.test(path)) return false;
  return true;
}
