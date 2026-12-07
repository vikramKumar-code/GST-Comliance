import { useEffect, useId } from 'react';
import { createPortal } from 'react-dom';
import { X, Keyboard } from 'lucide-react';
import Button from '../ui/Button';
import { useFocusTrap } from '../../hooks/useFocusTrap';

export default function KeyboardShortcutsModal({ isOpen, onClose }) {
  const titleId = useId();
  const dialogRef = useFocusTrap(isOpen, onClose);

  useEffect(() => {
    if (!isOpen) return;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
  const modKey = isMac ? '⌘' : 'Ctrl';

  const shortcuts = [
    { key: `${modKey} + N`, label: 'New Sales Invoice', path: '/sales/invoices' },
    { key: `${modKey} + B`, label: 'Record Purchase Bill', path: '/purchases/bills' },
    { key: `${modKey} + K`, label: 'Search & Verify 15-Digit GSTIN', path: '/taxpayer-search' },
    { key: 'Shift + ?', label: 'Open Keyboard Shortcuts Guide' },
    { key: 'Esc', label: 'Close Active Modal / Dropdown' }
  ];

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-sm animate-in"
    >
      <div
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md max-h-[90vh] overflow-y-auto bg-white rounded-xl border border-slate-200 shadow-popover p-5 sm:p-6 space-y-5"
      >
        <div className="flex items-center justify-between pb-3 border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-brand-50 border border-brand-200 text-brand-700 flex items-center justify-center">
              <Keyboard className="w-4 h-4" />
            </div>
            <div>
              <h2 id={titleId} className="text-sm font-bold text-slate-900 mb-0">
                Keyboard Shortcuts
              </h2>
              <p className="text-[11px] text-slate-500 mb-0">
                Accelerate your daily billing &amp; return workflows
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close keyboard shortcuts"
            className="min-h-9 min-w-9 flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-2">
          {shortcuts.map((sc, idx) => (
            <div
              key={idx}
              className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-slate-50 border border-slate-200/70 text-xs"
            >
              <span className="font-medium text-slate-700">{sc.label}</span>
              <kbd className="px-2 py-1 rounded-md bg-white border border-slate-300 font-mono text-[11px] font-bold text-slate-800 shadow-2xs shrink-0">
                {sc.key}
              </kbd>
            </div>
          ))}
        </div>

        <div className="pt-2 flex justify-end">
          <Button variant="outline" size="sm" onClick={onClose}>
            Got it (Esc)
          </Button>
        </div>
      </div>
    </div>,
    document.body
  );
}
