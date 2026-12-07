import { useCallback, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import Header from './Header';
import Sidebar from './Sidebar';
import Breadcrumbs from './Breadcrumbs';
import { useKeyboardShortcuts } from '../../hooks/useKeyboardShortcuts';
import KeyboardShortcutsModal from '../common/KeyboardShortcutsModal';
import Loader from '../common/Loader';

/**
 * Modern modular MainLayout component with responsive drawer, footer, and power-user hotkeys
 */
export default function MainLayout({ children }) {
  const { switchingWorkspace } = useAuth();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [shortcutsModalOpen, setShortcutsModalOpen] = useState(false);
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);
  const openSidebar = useCallback(() => setSidebarOpen(true), []);
  const openShortcuts = useCallback(() => setShortcutsModalOpen(true), []);

  useKeyboardShortcuts({
    onOpenShortcuts: openShortcuts,
  });

  return (
    <div className="zoho-app-shell">
      <Sidebar isOpen={sidebarOpen} onClose={closeSidebar} />
      <div className="zoho-main-content">
        <Header onOpenSidebar={openSidebar} />
        <main className="zoho-page-body animate-in flex-1">
          <Breadcrumbs />
          {children}
        </main>
        <footer className="bg-white border-t border-slate-200/90 py-3.5 px-4 sm:px-6 text-slate-600 text-xs flex justify-between items-center flex-wrap gap-2">
          <span className="text-slate-500">
            © {new Date().getFullYear()} CandidTax • Enterprise GST Compliance &amp; Billing
          </span>
          <div className="flex items-center gap-3 sm:gap-4 flex-wrap">
            <button
              type="button"
              onClick={() => setShortcutsModalOpen(true)}
              className="hidden sm:inline-flex text-slate-600 hover:text-brand-800 transition items-center gap-1 cursor-pointer"
              title="View keyboard shortcuts"
            >
              <span>Shortcuts</span>
              <kbd className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-300 font-mono text-[11px] text-slate-700">?</kbd>
            </button>
            <Link to="/privacy" className="text-slate-600 hover:text-brand-800 transition no-underline">
              Privacy Policy
            </Link>
            <Link to="/terms" className="text-slate-600 hover:text-brand-800 transition no-underline">
              Terms of Service
            </Link>
          </div>
        </footer>
      </div>

      <KeyboardShortcutsModal
        isOpen={shortcutsModalOpen}
        onClose={() => setShortcutsModalOpen(false)}
      />

      {switchingWorkspace && (
        <div
          className="fixed inset-0 z-[70] bg-slate-950/35 backdrop-blur-[2px] flex items-center justify-center p-4"
          role="status"
          aria-live="polite"
          aria-label="Switching taxpayer workspace"
        >
          <div className="bg-white rounded-2xl border border-slate-200 shadow-popover px-6 py-4 min-w-[240px]">
            <Loader message="Switching taxpayer workspace..." size="md" className="p-2" />
          </div>
        </div>
      )}
    </div>
  );
}
