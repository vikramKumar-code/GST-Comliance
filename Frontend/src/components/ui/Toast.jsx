import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, AlertTriangle, XCircle, Info, X } from 'lucide-react';
import { ToastContext } from './toastContext';
import { sanitizeUserMessage } from '../../utils/errorMessages';

let toastIdCounter = 0;
const DUPLICATE_TOAST_WINDOW_MS = 2500;

/**
 * Global accessible Toast notification provider to replace blocking window.alert() calls.
 */
export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const timersRef = useRef(new Map());
  const recentToastsRef = useRef(new Map());

  useEffect(() => {
    const activeTimers = timersRef.current;
    return () => {
      activeTimers.forEach((timerId) => clearTimeout(timerId));
      activeTimers.clear();
    };
  }, []);

  const removeToast = useCallback((id) => {
    const existingTimer = timersRef.current.get(id);
    if (existingTimer) {
      clearTimeout(existingTimer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const showToast = useCallback(
    ({ title, message, type = 'info', duration = 4500 }) => {
      const safeMessage =
        type === 'error' || type === 'warning'
          ? sanitizeUserMessage(message, 'Something went wrong. Please try again later.')
          : String(message || '').trim();

      const dedupeKey = `${type}:${title || ''}:${safeMessage}`;
      const now = Date.now();
      const lastShown = recentToastsRef.current.get(dedupeKey);
      if (lastShown && now - lastShown < DUPLICATE_TOAST_WINDOW_MS) {
        return null;
      }
      recentToastsRef.current.set(dedupeKey, now);

      // Prune stale dedupe entries
      for (const [k, ts] of recentToastsRef.current.entries()) {
        if (now - ts > DUPLICATE_TOAST_WINDOW_MS * 2) {
          recentToastsRef.current.delete(k);
        }
      }

      const id = ++toastIdCounter;
      setToasts((prev) => {
        if (prev.some((t) => t.type === type && t.title === title && t.message === safeMessage)) {
          return prev;
        }
        return [...prev.slice(-3), { id, title, message: safeMessage, type }];
      });
      if (duration > 0) {
        const timerId = setTimeout(() => {
          timersRef.current.delete(id);
          setToasts((prev) => prev.filter((t) => t.id !== id));
        }, duration);
        timersRef.current.set(id, timerId);
      }
      return id;
    },
    []
  );

  const api = useMemo(
    () => ({
      show: showToast,
      success: (message, title = 'Success') => showToast({ title, message, type: 'success' }),
      error: (message, title = 'Action Needed') => showToast({ title, message, type: 'error', duration: 6000 }),
      warning: (message, title = 'Please Check') => showToast({ title, message, type: 'warning', duration: 5500 }),
      info: (message, title = 'Notice') => showToast({ title, message, type: 'info' }),
      dismiss: removeToast,
    }),
    [showToast, removeToast]
  );

  return (
    <ToastContext.Provider value={api}>
      {children}

      {/* Non-blocking Live Notification Region */}
      {toasts.length > 0 && (
        <div
          aria-live="polite"
          className="fixed top-4 right-4 z-[9999] flex flex-col gap-2.5 w-[calc(100vw-2rem)] max-w-sm pointer-events-none"
        >
          {toasts.map((t) => {
            const styles = {
              success: 'bg-white border-emerald-200 border-l-4 border-l-emerald-600 text-slate-900',
              error: 'bg-white border-rose-200 border-l-4 border-l-rose-600 text-slate-900',
              warning: 'bg-white border-amber-200 border-l-4 border-l-amber-500 text-slate-900',
              info: 'bg-white border-brand-200 border-l-4 border-l-brand-700 text-slate-900',
            };
            const icons = {
              success: <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />,
              error: <XCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />,
              warning: <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />,
              info: <Info className="w-4 h-4 text-brand-700 shrink-0 mt-0.5" />,
            };

            return (
              <div
                key={t.id}
                role="status"
                className={`pointer-events-auto rounded-xl border shadow-popover p-3.5 flex items-start gap-3 animate-in ${styles[t.type] || styles.info
                  }`}
              >
                {icons[t.type] || icons.info}
                <div className="min-w-0 flex-1">
                  {t.title && <p className="text-xs font-semibold text-slate-900 mb-0">{t.title}</p>}
                  {t.message && (
                    <p className="text-xs text-slate-600 mt-0.5 leading-relaxed mb-0 break-words">
                      {t.message}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => removeToast(t.id)}
                  aria-label="Dismiss notification"
                  className="p-1 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </ToastContext.Provider>
  );
}





