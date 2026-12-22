import { useEffect, type ReactNode } from 'react';
import { useLocation } from 'wouter';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Loader2, XCircle } from 'lucide-react';

import { adminFetch, useAdminSession } from '@/lib/admin-api';
import { AdminHeader } from '@/components/AdminHeader';
import { AdminWhatsAppInbox } from '@/components/AdminWhatsAppInbox';
import { AdminAutoSend } from '@/components/AdminAutoSend';
import { AdminCampaigns } from '@/components/AdminCampaigns';
import { type OutboxMessage, type SettingsView, type WhatsappMode } from '@workspace/admin-client';
import { OUTBOX_KEY } from '@/components/AdminWhatsAppOutbox';

/**
 * Everything WhatsApp in one place: is sending working, the guest inbox with
 * its outbox tab (every message the site sends, with approve / cancel), which kinds go out by themselves, the
 * Meta templates in use, and which Railway variables are set. Secret values
 * are never shown — only whether they are set.
 */

type Outbox = { configured: boolean; enabled: boolean; mode: WhatsappMode; messages: OutboxMessage[] };

const SETTINGS_KEY = ['/api/admin/settings'];
const GROUPS = ['WhatsApp', 'WhatsApp agent', 'Caretaker alerts'];

/** The Meta templates the site sends, for reference. Approval is checked in WhatsApp Manager. */
const TEMPLATES: { name: string; use: string }[] = [
  { name: 'rk_payment_received_id', use: 'Website payment received: booking confirmed + Upload ID button (immediately, any hour)' },
  { name: 'rk_booking_received', use: 'OTA bookings: sent the moment the booking exists, with the refundable ₹2,500 deposit in bold (once ticked)' },
  { name: 'rk_verification_reminder / rk_verification_reminder_deposit', use: 'ID still pending: at payment, then 10 am, 3 pm and 8 pm in the 48 hours before check-in (deposit wording once WHATSAPP_VERIFICATION_TEMPLATE is set)' },
  { name: 'rk_booking_confirmation_pdf', use: 'Confirmation PDF with house rules, once the ID is verified, never twice (goes at payment once a template without "ID verified" is approved)' },
  { name: 'rk_checkin_reminder', use: 'Day before check-in, 10 am (after verification)' },
  { name: 'rk_deposit_refunded', use: 'After you approve the deposit refund in Ryan and Razorpay processes it: tells the guest it is on its way back (once WHATSAPP_DEPOSIT_TEMPLATES is on)' },
  { name: 'rk_checkin_deposit', use: 'Check-in day, 12 noon, or at once from Guest arrived / the arrival QR: welcome + Pay deposit button, every 3 h until paid (once WHATSAPP_DEPOSIT_TEMPLATES is on)' },
  { name: 'rk_balance_due', use: 'Website/direct stays with a balance: 10 am the day before check-in, 2 pm check-in day, 7 pm each evening, 8 am check-out day, with the confirmation PDF and its UPI QR (once BALANCE_REMINDERS is on)' },
  { name: 'rk_*_v2 (nine templates)', use: 'The 10-step flow rewritten in one voice (docs/whatsapp-templates-v2.md). Once all nine are approved in Meta, WHATSAPP_TEMPLATES_V2=on swaps them in: the confirmation PDF then goes at payment, and the check-in welcome becomes a Stay details button that stops at check-out' },
  { name: 'rk_checkin_welcome', use: 'Check-in day, 12 noon, with the Wi-Fi poster and house rules PDF; with deposit templates on, only after the deposit is paid' },
  { name: 'rk_checkout_today / rk_checkout_deposit', use: 'Check-out day, 10 am (deposit wording once WHATSAPP_CHECKOUT_TEMPLATE is set)' },
  { name: 'rk_review_general / rk_review_pet / rk_review_short', use: 'Review ask 2 pm on check-out day, one reminder 6 pm next day' },
  { name: 'rk_owner_new_booking', use: 'Every new booking, to your own WhatsApp' },
  { name: 'rk_caretaker_alert', use: 'Caretaker alerts (once WHATSAPP_CARETAKER_TEMPLATE is set)' },
  { name: 'rk_management_id_pack', use: 'Verified guest IDs as one PDF to Sobuj Potro management, 12 noon the day before check-in, or as soon as every ID is verified if that is later (once WHATSAPP_MANAGEMENT_TEMPLATE and MANAGEMENT_WHATSAPP are set)' },
  { name: 'rk_enquiry_quote / rk_dates_available', use: 'Enquiry quote; dates free again' },
  { name: 'rk_extra_payment', use: "Ask to pay on WhatsApp, from a stay's console buttons, when the guest's 24-hour window is closed: the amount still due (on a channel booking, the extras charged directly) with a Pay now button to the stay's payment page. Inside the window a chat message with a Pay button goes instead, no template needed" },
  { name: 'rk_poush_mela_info', use: 'Poush Mela 2026 details with a Poush Mela details button and one-word replies (MELA, PROGRAMME, TRAFFIC, STAY) that Hermes answers. Sent only by you from a chat, never automatically (shows once WHATSAPP_POUSH_MELA_TEMPLATE=on)' },
  { name: 'rk_invoice / rk_arrival_pack', use: 'Invoice and arrival pack sent from the console' },
];

function Section({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h2 className="font-serif text-2xl text-primary">{title}</h2>
      <p className="mt-1 text-[13px] text-muted-foreground">{description}</p>
      <div className="mt-4">{children}</div>
    </section>
  );
}

export default function AdminWhatsApp() {
  const [, navigate] = useLocation();
  const session = useAdminSession();
  const signedIn = session.data?.signedIn === true;

  useEffect(() => {
    if (session.isSuccess && !signedIn) navigate('/admin/login', { replace: true });
  }, [session.isSuccess, signedIn, navigate]);

  const outbox = useQuery({ queryKey: OUTBOX_KEY, queryFn: () => adminFetch<Outbox>('/api/notifications'), enabled: signedIn, refetchInterval: 60_000 });
  const settings = useQuery({ queryKey: SETTINGS_KEY, queryFn: () => adminFetch<SettingsView>('/api/admin/settings'), enabled: signedIn });

  if (session.isLoading || (session.isSuccess && !signedIn)) {
    return (
      <div className="grid min-h-[100dvh] place-items-center bg-background">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  const o = outbox.data;
  const w = settings.data?.whatsapp;
  const manual = o?.mode === 'manual';
  const variables = (settings.data?.railway ?? []).filter((v) => GROUPS.includes(v.group));

  return (
    <div className="min-h-[100dvh] bg-background text-foreground">
      <AdminHeader eyebrow="Guests" title="WhatsApp" />
      <main className="mx-auto max-w-[1180px] space-y-10 px-5 py-8 md:px-8 md:py-10">
        <Section title="Status" description="Whether the site can send WhatsApp messages from the business number right now.">
          <div className="grid gap-3 rounded-2xl border border-border bg-card p-5 text-sm md:grid-cols-3" data-testid="card-whatsapp-status">
            <p><span className="block text-xs font-bold uppercase tracking-[.08em] text-muted-foreground">Mode</span>{manual ? 'Manual (your own WhatsApp)' : 'Business API (automatic)'}</p>
            <p><span className="block text-xs font-bold uppercase tracking-[.08em] text-muted-foreground">API credentials</span>{o?.configured ? 'Set' : 'Missing'}</p>
            <p><span className="block text-xs font-bold uppercase tracking-[.08em] text-muted-foreground">Sending</span>{o?.enabled ? 'On' : 'Off'}</p>
            {w && !w.readiness.ready && (
              <p className="text-[#A65E45] md:col-span-3">Not ready: {w.readiness.missing.join(', ')}</p>
            )}
            {w?.readiness.warnings.map((warning) => (
              <p key={warning} className="text-[13px] text-muted-foreground md:col-span-3">{warning}</p>
            ))}
          </div>
        </Section>

        <AdminWhatsAppInbox enabled={signedIn} />

        <Section title="Offers" description="Send an offer with a Meta-approved marketing template, only to guests who agreed to hear from you. Nothing goes out until you press Send and confirm.">
          <AdminCampaigns enabled={signedIn} />
        </Section>

        <Section title="Messages that send themselves" description="Ticked kinds go out without waiting for you. Changing this asks for your admin password.">
          <AdminAutoSend />
        </Section>

        <Section title="Templates" description="The Meta-approved templates the site uses. Check their approval in WhatsApp Manager → Message templates.">
          <ul className="grid gap-2 rounded-2xl border border-border bg-card p-5 text-[13px]">
            {TEMPLATES.map((t) => (
              <li key={t.name} className="grid gap-1 md:grid-cols-[minmax(0,320px)_1fr] md:gap-4">
                <code className="break-all text-primary">{t.name}</code>
                <span className="text-muted-foreground">{t.use}</span>
              </li>
            ))}
          </ul>
        </Section>

        <Section title="Variables and tokens" description="Railway variables for WhatsApp. Secret values are never shown here — only whether they are set. Change them in Railway → @workspace/api-server → Variables.">
          <ul className="grid gap-2 rounded-2xl border border-border bg-card p-5 text-[13px]" data-testid="list-whatsapp-variables">
            {variables.map((v) => (
              <li key={v.name} className="flex flex-wrap items-center gap-2">
                {v.set ? <CheckCircle2 size={15} className="text-primary" aria-label="Set" /> : <XCircle size={15} className="text-[#A65E45]" aria-label="Not set" />}
                <code className="text-primary">{v.name}</code>
                <span className="text-muted-foreground">{v.value ?? (v.set ? 'set' : 'not set')}</span>
              </li>
            ))}
          </ul>
        </Section>
      </main>
    </div>
  );
}
