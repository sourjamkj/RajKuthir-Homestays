import { useEffect, useId, useState, type CSSProperties, type ReactNode } from 'react';
import { HeroPhotos } from '@/components/HeroLights';
import { LightsSwitch } from '@/components/LightsSwitch';
import { screenZoom } from '@/lib/screen-fit';
import { CONFIG, asset } from '@/lib/site';

/** The host's own WhatsApp: the way out on every guest page, so no state is a dead end. */
export const HOST_WHATSAPP = `https://wa.me/${CONFIG.hostPhone.replace(/\D/g, '')}`;

/**
 * Fills the phone's screen even when its browser lays the page out at desktop width. That width also
 * matches the computer rules in guest-portal.css, so their card size, centring margin and corners are undone here.
 */
function useScreenFit(): CSSProperties {
  const [style, setStyle] = useState<CSSProperties>({});
  useEffect(() => {
    const fit = () => {
      const z = screenZoom(window.innerWidth, window.screen.width);
      setStyle(z === 1 ? {} : { zoom: z, width: '100%', height: `${window.innerHeight / z}px`, margin: 0, borderRadius: 0 });
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);
  return style;
}

/**
 * The guest's own pages: the villa behind, one screen of glass in front. Light works as on the homepage,
 * with its own parts: the page starts in Santiniketan's daylight, turns at sunrise and sunset, follows the
 * Lights switch, and a touch shows the other light under the finger.
 */
export function GuestShell({ children, pane, dock, testId }: { children: ReactNode; pane?: string; dock?: ReactNode; testId?: string }) {
  return (
    <div className="gp" style={useScreenFit()} data-testid={testId}>
      <HeroPhotos day={asset('stay-day.jpg')} night={asset('stay-night.jpg')} />
      <header className="gp-head">
        <a href="/">Raj Kuthir Homestays <span className="whitespace-nowrap">– Sobuj Potro</span></a>
        <LightsSwitch className="gp-glass gp-lights" />
      </header>
      <main key={pane} className="gp-in">
        <div className="gp-col gp-fresh">{children}</div>
      </main>
      {dock}
    </div>
  );
}

/** The one big thing on a screen, and the name and line under it. */
export function Lead({ big, bangla = false, name, sub }: { big: ReactNode; bangla?: boolean; name: ReactNode; sub?: ReactNode }) {
  return (
    <>
      <h1 className={`gp-big ${bangla ? '' : 'gp-num'}`} lang={bangla ? 'bn' : undefined}>{big}</h1>
      <p className="gp-name">{name}</p>
      {sub && <div className="gp-sub">{sub}</div>}
      <div className="gp-gap" />
    </>
  );
}

/** A panel that slides over the page: Escape, Close or a tap outside closes it, and focus goes back to what opened it. */
export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const [opener] = useState(() => document.activeElement);
  const id = useId();
  useEffect(() => () => { if (opener instanceof HTMLElement) opener.focus(); }, [opener]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    <div role="dialog" aria-modal="true" aria-labelledby={id} className="gp-sheet" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h2 id={id}>{title}</h2>
          <button type="button" autoFocus onClick={onClose} className="gp-mark min-h-11 px-2">Close</button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function MessageHost() {
  return (
    <a href={HOST_WHATSAPP} target="_blank" rel="noreferrer" className="gp-or" data-testid="link-message-host">Message us on WhatsApp</a>
  );
}

/** What went wrong, inside the panel the guest is looking at; the WhatsApp button is always beside it. */
export function PanelError({ children }: { children: ReactNode }) {
  return <p className="gp-strong mb-4" role="alert">{children}</p>;
}

