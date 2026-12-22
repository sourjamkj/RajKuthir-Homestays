import { useEffect, useState } from 'react';
import { useLocation } from 'wouter';
import { MELA_PATH, melaLinkShown } from '@/lib/mela-link';

/** A glowing pill to the Poush Mela page, bottom left, only in mela season (see lib/mela-link.ts). */
export function MelaLink() {
  const [path] = useLocation();
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => setNow(Date.now()), []); // after first paint only: the prerendered HTML has no date
  if (now === null || !melaLinkShown(path, now)) return null;
  return (
    <a
      href={MELA_PATH}
      className="mela-link fixed bottom-4 left-4 z-40 flex items-center gap-2 rounded-full bg-[#b8341c] px-4 py-2.5 text-sm font-semibold text-white shadow-[0_8px_24px_rgba(184,52,28,.4)]"
      data-testid="link-poush-mela"
    >
      <span aria-hidden="true" className="mela-dot relative h-2.5 w-2.5 rounded-full bg-[#ffd27a]" />
      Poush Mela<span className="hidden sm:inline"> 23–28 Dec: stay with us</span> →
    </a>
  );
}
