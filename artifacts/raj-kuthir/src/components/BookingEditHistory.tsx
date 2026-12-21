import { useQuery } from '@tanstack/react-query';
import { getBookingEdits, type BookingEdit } from '@workspace/admin-client';

const WHO: Record<BookingEdit['via'], string> = {
  console: 'You, in the console',
  'owner app': 'You, in the owner app',
  Claude: 'Claude',
  Ryan: 'Ryan on Telegram',
  site: 'The site (a sync, a payment or another button)',
};

function when(iso: string): string {
  return new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

/** Every recorded change to one booking, newest first. Recording started on 21 Dec 2026. */
export function BookingEditHistory({ bookingId }: { bookingId: string }) {
  const edits = useQuery({ queryKey: ['booking-edits', bookingId], queryFn: () => getBookingEdits(bookingId), retry: false });
  const rows = edits.data?.edits ?? [];
  return (
    <details className="mt-4 rounded-lg border border-border p-3 text-sm" data-testid={`booking-edits-${bookingId}`}>
      <summary className="cursor-pointer font-semibold">Edit history{edits.data ? ` (${rows.length})` : ''}</summary>
      {edits.isLoading && <p className="mt-2 text-muted-foreground">Loading…</p>}
      {edits.isError && <p className="mt-2 text-muted-foreground">The history didn't load. Try again in a moment.</p>}
      {edits.data && rows.length === 0 && <p className="mt-2 text-muted-foreground">No changes recorded yet. Recording started on 21 Dec 2026.</p>}
      <ol className="mt-2 space-y-3">
        {rows.map((edit, i) => (
          <li key={edit.at + i} className="border-t border-border pt-2 first:border-0 first:pt-0">
            <p className="text-xs text-muted-foreground">
              {when(edit.at)} · {WHO[edit.via]}
            </p>
            <ul className="mt-1 space-y-0.5">
              {edit.lines.map((line) => (
                <li key={line.field}>
                  <span className="font-semibold">{line.field}:</span> {line.from} → {line.to}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>
    </details>
  );
}
