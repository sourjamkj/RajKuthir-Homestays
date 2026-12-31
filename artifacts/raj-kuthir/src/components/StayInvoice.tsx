import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, FileText, Link2, Loader2, Mail, MessageCircle, Share2 } from 'lucide-react';

import { adminFetch } from '@/lib/admin-api';
import { ConfirmBox } from '@/components/ConfirmBox';
import { preferredWhatsappUrl } from '@/lib/whatsapp-link';

/**
 * The invoice line on a stay in Guests: its number and what the automatic
 * check-out email is doing, plus Download, Email and "Paid in full".
 */

export type InvoiceStatus = {
  number: string | null;
  emailedAt: string | null;
  emailTo: string | null;
  email: string | null;
  autoStatus: string;
  needsAction: boolean;
  whatsappReady: boolean;
  canInvoice: boolean;
  problem: string | null;
  otaDocuments: Array<{ id: string; kind: 'voucher' | 'cancellation' | 'statement' | 'other'; filename: string; createdAt: string }>;
};

const KIND_LABEL: Record<string, string> = { voucher: 'OTA voucher', cancellation: 'Cancellation', statement: 'Statement', other: 'OTA document' };

/**
 * A PDF made on the spot gets a new address each time it is opened: a phone's
 * browser can show the copy it kept from an earlier visit to the same one.
 */
const freshUrl = (url: string) => `${url}?at=${Date.now()}`;

/**
 * Shares a PDF through the phone's share sheet — WhatsApp included — with
 * the file attached. Where the browser cannot share files (most desktops),
 * opens it instead so it can be saved and attached by hand.
 */
export async function sharePdf(url: string, filename: string): Promise<'shared' | 'opened'> {
  try {
    const response = await fetch(freshUrl(url), { credentials: 'include' });
    if (!response.ok) throw new Error('fetch failed');
    // The server's dated name, so a shared copy never collides with an older one on a phone.
    const named = response.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1];
    const file = new File([await response.blob()], named ?? filename, { type: 'application/pdf' });
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: filename });
      return 'shared';
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return 'shared';
  }
  window.open(freshUrl(url), '_blank', 'noopener');
  return 'opened';
}

export const INVOICES_KEY = ['/api/admin/invoices'];

export function useInvoiceStatuses(bookingIds: string[]) {
  return useQuery({
    queryKey: [...INVOICES_KEY, bookingIds.join(',')],
    queryFn: () => adminFetch<{ invoices: Record<string, InvoiceStatus> }>(`/api/admin/invoices?ids=${bookingIds.join(',')}`),
    enabled: bookingIds.length > 0,
    staleTime: 30_000,
  });
}

const PILL =
  'inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-[10px] font-bold uppercase tracking-[.07em] text-primary transition-colors hover:border-primary disabled:opacity-40';

export function StayInvoice({ bookingId, status }: { bookingId: string; status: InvoiceStatus | undefined }) {
  const queryClient = useQueryClient();
  const [message, setMessage] = useState<string | null>(null);
  const [to, setTo] = useState('');
  const [asking, setAsking] = useState(false);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: INVOICES_KEY });
    void queryClient.invalidateQueries({ queryKey: ['/api/admin/guest-stays'] });
  };

  const email = useMutation({
    mutationFn: () =>
      adminFetch<{ to: string }>(`/api/admin/bookings/${bookingId}/invoice/email`, {
        method: 'POST',
        body: JSON.stringify(to.trim() ? { to: to.trim() } : {}),
      }),
    onSuccess: (data) => {
      setMessage(`Invoice emailed to ${data.to}.`);
      setAsking(false);
      refresh();
    },
    onError: (error) => setMessage(error instanceof Error ? error.message : 'Could not email the invoice.'),
  });

  // WhatsApp: sent with the PDF attached when the Cloud API is set up;
  // otherwise opens your WhatsApp with a message and a private PDF link.
  const whatsapp = useMutation({
    mutationFn: async () => {
      const tab = window.open('', '_blank');
      try {
        const result = await adminFetch<{ sent: boolean; to?: string; whatsappUrl?: string | null; text?: string }>(
          `/api/admin/bookings/${bookingId}/invoice/whatsapp`,
          { method: 'POST', body: '{}' },
        );
        if (result.sent) tab?.close();
        else if (tab && result.whatsappUrl) tab.location.href = preferredWhatsappUrl(result.whatsappUrl);
        else tab?.close();
        return result;
      } catch (error) {
        tab?.close();
        throw error;
      }
    },
    onSuccess: (result) => {
      setMessage(
        result.sent
          ? `Invoice sent on WhatsApp to +${result.to}.`
          : result.whatsappUrl
            ? 'WhatsApp opened with the invoice link — press send.'
            : 'No WhatsApp number on this booking. Copy the message: ' + (result.text ?? ''),
      );
      refresh();
    },
    onError: (error) => setMessage(error instanceof Error ? error.message : 'Could not prepare the WhatsApp message.'),
  });

  // A Razorpay link for what the confirmation shows as still to pay. Nothing goes to the guest: you forward it.
  const payLink = useMutation({
    mutationFn: () => adminFetch<{ url: string; amountPaise: number }>(`/api/admin/bookings/${bookingId}/payment-link`, { method: 'POST', body: '{}' }),
    onSuccess: (data) => {
      void navigator.clipboard?.writeText(data.url).catch(() => undefined);
      setMessage(`Payment link for ₹${(data.amountPaise / 100).toLocaleString('en-IN')} (copied, valid 7 days): ${data.url}`);
    },
    onError: (error) => setMessage(error instanceof Error ? error.message : 'Could not make the payment link.'),
  });

  // Sends the guest what is still to pay, with a Pay button (Sourja, 21 Dec 2026). A box shows who gets what first; Send sends.
  const [confirmAsk, setConfirmAsk] = useState(false);
  const preview = useQuery({
    queryKey: ['payment-request-preview', bookingId],
    queryFn: () =>
      adminFetch<{ amountPaise: number; to: string; guestName: string | null; how: 'chat' | 'template'; text: string }>(
        `/api/admin/bookings/${bookingId}/payment-request`,
      ),
    enabled: confirmAsk,
    retry: false,
    staleTime: 0,
  });
  const askToPay = useMutation({
    mutationFn: () =>
      adminFetch<{ amountPaise: number; how: 'chat' | 'template'; to: string }>(`/api/admin/bookings/${bookingId}/payment-request`, { method: 'POST', body: '{}' }),
    onSuccess: (data) => {
      setConfirmAsk(false);
      setMessage(
        `Asked +${data.to} to pay ₹${(data.amountPaise / 100).toLocaleString('en-IN')} on WhatsApp, ${data.how === 'chat' ? 'in the chat with a Pay button' : 'with the payment template and its Pay button'}.`,
      );
      refresh();
    },
    onError: (error) => {
      setConfirmAsk(false);
      setMessage(error instanceof Error ? error.message : 'Could not send the payment request.');
    },
  });

  const paid = useMutation({
    mutationFn: () =>
      adminFetch<{ emailed: string | null; note?: string }>(`/api/admin/bookings/${bookingId}/paid-in-full`, { method: 'POST', body: '{}' }),
    onSuccess: (data) => {
      setMessage(data.emailed ? `Marked paid in full and invoice emailed to ${data.emailed}.` : `Marked paid in full. ${data.note ?? ''}`);
      refresh();
    },
    onError: (error) => setMessage(error instanceof Error ? error.message : 'Could not update.'),
  });

  if (!status) return null;

  return (
    <div className="mt-2 text-[11px] text-muted-foreground" data-testid={`invoice-${bookingId}`}>
      <p className={status.needsAction ? 'text-[#8a6320]' : undefined}>
        <span className="font-bold text-primary">Invoice</span>
        {status.number ? ` ${status.number}` : ''} · {status.canInvoice ? status.autoStatus : status.problem}
      </p>
      {status.canInvoice && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <a href={`/api/admin/bookings/${bookingId}/confirmation.pdf`} target="_blank" rel="noreferrer" className={PILL} onClick={(event) => { event.currentTarget.href = freshUrl(`/api/admin/bookings/${bookingId}/confirmation.pdf`); }} title="Booking confirmation with payment summary and UPI QR for the balance">
            <FileText size={11} /> Confirmation
          </a>
          <button
            type="button"
            className={PILL}
            aria-label="Share the booking confirmation"
            onClick={() => void sharePdf(`/api/admin/bookings/${bookingId}/confirmation.pdf`, 'Booking-Confirmation.pdf')}
          >
            <Share2 size={11} />
          </button>
          <button
            type="button"
            className={PILL}
            disabled={payLink.isPending}
            onClick={() => payLink.mutate()}
            title="A Razorpay payment link for the balance on the confirmation, to forward to the guest"
            data-testid={`button-payment-link-${bookingId}`}
          >
            {payLink.isPending ? <Loader2 size={11} className="animate-spin" /> : <Link2 size={11} />} Payment link
          </button>
          <button
            type="button"
            className={PILL}
            disabled={askToPay.isPending}
            onClick={() => setConfirmAsk(true)}
            title="Shows what the guest will get, then sends it on WhatsApp when you press Send"
            data-testid={`button-ask-to-pay-${bookingId}`}
          >
            {askToPay.isPending ? <Loader2 size={11} className="animate-spin" /> : <Link2 size={11} />} Ask to pay on WhatsApp
          </button>
          <ConfirmBox
            open={confirmAsk}
            title="Send this payment request?"
            description="This goes to the guest on WhatsApp with a Pay button."
            confirmLabel="Send on WhatsApp"
            onConfirm={() => askToPay.mutate()}
            onCancel={() => setConfirmAsk(false)}
            pending={askToPay.isPending}
            disabled={!preview.data}
            error={preview.error instanceof Error ? preview.error.message : null}
            testId={`confirm-ask-to-pay-${bookingId}`}
          >
            {preview.isLoading && <p className="text-muted-foreground">Checking what is due…</p>}
            {preview.data && (
              <>
                <p>
                  <span className="font-bold">To:</span> {preview.data.guestName ?? 'Guest'}, +{preview.data.to}
                </p>
                <p>
                  <span className="font-bold">Amount:</span> ₹{(preview.data.amountPaise / 100).toLocaleString('en-IN')}
                </p>
                <p className="text-[12px] text-muted-foreground">
                  {preview.data.how === 'chat' ? 'As a chat message, since the guest wrote in the last 24 hours.' : 'As the approved payment template, since the guest has not written in the last 24 hours.'}
                </p>
                <p className="whitespace-pre-wrap rounded-lg border border-border bg-background p-3 text-[12px]">{preview.data.text}</p>
              </>
            )}
          </ConfirmBox>
        </div>
      )}
      {status.otaDocuments.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {status.otaDocuments.map((doc) => (
            <span key={doc.id} className="inline-flex items-center gap-1">
              <a href={`/api/admin/ota-documents/${doc.id}`} target="_blank" rel="noreferrer" className={PILL} title={doc.filename}>
                <FileText size={11} /> {KIND_LABEL[doc.kind] ?? 'OTA document'}
              </a>
              <button type="button" className={PILL} aria-label={`Share ${doc.filename}`} onClick={() => void sharePdf(`/api/admin/ota-documents/${doc.id}`, doc.filename)}>
                <Share2 size={11} />
              </button>
            </span>
          ))}
        </div>
      )}
      {status.canInvoice && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <a href={`/api/admin/bookings/${bookingId}/invoice.pdf`} target="_blank" rel="noreferrer" className={PILL} onClick={(event) => { event.currentTarget.href = freshUrl(`/api/admin/bookings/${bookingId}/invoice.pdf`); setTimeout(refresh, 1500); }}>
            <FileText size={11} /> Our invoice
          </a>
          <button
            type="button"
            className={PILL}
            aria-label="Share our invoice"
            onClick={() => {
              void sharePdf(`/api/admin/bookings/${bookingId}/invoice.pdf`, `Invoice-${(status.number ?? 'Raj-Kuthir').replace(/\//g, '-')}.pdf`).then(refresh);
            }}
          >
            <Share2 size={11} />
          </button>
          <button type="button" className={PILL} onClick={() => whatsapp.mutate()} disabled={whatsapp.isPending}>
            {whatsapp.isPending ? <Loader2 size={11} className="animate-spin" /> : <MessageCircle size={11} />} WhatsApp
          </button>
          <button type="button" className={PILL} onClick={() => (status.email && !asking ? email.mutate() : setAsking((value) => !value))} disabled={email.isPending}>
            {email.isPending ? <Loader2 size={11} className="animate-spin" /> : <Mail size={11} />} Email{status.emailedAt ? ' again' : ''}
          </button>
          {status.autoStatus.startsWith('Balance not recorded') && (
            <button type="button" className={PILL} onClick={() => paid.mutate()} disabled={paid.isPending}>
              {paid.isPending ? <Loader2 size={11} className="animate-spin" /> : <Check size={11} />} Paid in full
            </button>
          )}
        </div>
      )}
      {asking && (
        <form
          className="mt-1.5 flex flex-wrap items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            email.mutate();
          }}
        >
          <input
            id={`invoice-to-${bookingId}`}
            type="email"
            required
            value={to}
            onChange={(event) => setTo(event.target.value)}
            placeholder={status.email ?? 'guest@email.com'}
            className="rounded-full border border-border bg-background px-3 py-1 text-[11px] text-primary"
          />
          <button type="submit" className={PILL} disabled={email.isPending}>Send</button>
        </form>
      )}
      {message && <p className="mt-1 text-primary" role="status">{message}</p>}
    </div>
  );
}
