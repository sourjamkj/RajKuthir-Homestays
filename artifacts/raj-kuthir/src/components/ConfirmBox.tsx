import type { ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';

/**
 * One clear confirm step for an action that reaches a guest or changes money: what will happen, then
 * Cancel or the action's own button (Sourja, 21 Dec 2026: "write a save button then...why twice?").
 */
export function ConfirmBox({
  open,
  title,
  description,
  children,
  confirmLabel,
  onConfirm,
  onCancel,
  pending = false,
  disabled = false,
  error,
  testId,
}: {
  open: boolean;
  title: string;
  description?: string;
  children?: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  pending?: boolean;
  disabled?: boolean;
  error?: string | null;
  testId?: string;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onCancel())}>
      <DialogContent className="max-w-md" data-testid={testId}>
        <DialogHeader>
          <DialogTitle className="font-journal text-xl text-primary">{title}</DialogTitle>
          {description && <DialogDescription className="text-[13px]">{description}</DialogDescription>}
        </DialogHeader>
        {children && <div className="space-y-2 text-[13px] text-primary">{children}</div>}
        {error && <p className="text-[12px] text-[#A65E45]">{error}</p>}
        <div className="mt-2 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-full border border-border px-4 py-2 text-[11px] font-bold uppercase tracking-[.08em] text-primary"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={pending || disabled}
            className="flex items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-[11px] font-bold uppercase tracking-[.08em] text-primary-foreground disabled:opacity-40"
            data-testid={testId ? `${testId}-confirm` : undefined}
          >
            {pending && <Loader2 size={13} className="animate-spin" />} {confirmLabel}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
