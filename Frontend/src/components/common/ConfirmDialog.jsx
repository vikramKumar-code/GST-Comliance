import { useEffect, useId } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Info } from 'lucide-react';
import Button from '../ui/Button';
import { useFocusTrap } from '../../hooks/useFocusTrap';

/**
 * Reusable accessible ConfirmDialog component for destructive or high-impact actions
 */
export default function ConfirmDialog({
  isOpen,
  title = 'Are you sure?',
  message = 'This action cannot be undone.',
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  isDestructive = true,
  isLoading = false,
  onConfirm,
  onCancel,
}) {
  const titleId = useId();
  const dialogRef = useFocusTrap(isOpen, !isLoading ? onCancel : undefined);

  useEffect(() => {
    if (isOpen) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
    return () => {
      document.body.style.overflow = '';
    };
  }, [isOpen]);

  if (!isOpen) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-sm animate-in"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={() => !isLoading && onCancel?.()}
    >
      <div
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md max-h-[90vh] overflow-y-auto bg-white rounded-xl shadow-popover border border-slate-200/90 p-5"
      >
        <div className="flex items-start gap-3.5">
          <div
            className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${
              isDestructive
                ? 'bg-rose-50 text-rose-600 border border-rose-200/80'
                : 'bg-brand-50 text-brand-700 border border-brand-200/80'
            }`}
          >
            {isDestructive ? (
              <AlertTriangle className="w-5 h-5" />
            ) : (
              <Info className="w-5 h-5" />
            )}
          </div>
          <div className="flex-1 min-w-0">
            <h3 id={titleId} className="text-sm font-semibold text-slate-900 tracking-tight mb-0">
              {title}
            </h3>
            <p className="text-xs text-slate-600 mt-1.5 leading-relaxed mb-0">{message}</p>
          </div>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-end gap-2.5 pt-4 border-t border-slate-100">
          <Button
            variant="outline"
            size="sm"
            onClick={onCancel}
            disabled={isLoading}
          >
            {cancelLabel}
          </Button>
          <Button
            variant={isDestructive ? 'danger' : 'primary'}
            size="sm"
            onClick={onConfirm}
            isLoading={isLoading}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>,
    document.body
  );
}
