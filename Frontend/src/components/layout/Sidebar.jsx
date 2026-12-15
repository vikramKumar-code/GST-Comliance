import { useState, useEffect, useRef } from 'react';
import { NavLink, Link, useLocation } from 'react-router-dom';
import {
  LayoutDashboard,
  Briefcase,
  Search,
  Users,
  Package,
  Receipt,
  ShoppingCart,
  Landmark,
  UploadCloud,
  BarChart3,
  Sparkles,
  Settings,
  ChevronDown,
  ChevronRight,
  X,
  ChevronLeft,
  Crown,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import StatusBadge from '../common/StatusBadge';

export default function Sidebar({ isOpen, onClose }) {
  const { user } = useAuth();
  const location = useLocation();

  const [salesExpanded, setSalesExpanded] = useState(true);
  const [purchasesExpanded, setPurchasesExpanded] = useState(true);
  const [returnsExpanded, setReturnsExpanded] = useState(true);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const isOpenRef = useRef(isOpen);

  useEffect(() => {
    isOpenRef.current = isOpen;
  }, [isOpen]);

  // Close mobile sidebar on route change when open
  useEffect(() => {
    if (isOpenRef.current) {
      onClose?.();
    }
  }, [location.pathname, onClose]);

  const role = user?.workspaceRole || 'MEMBER';
  const userName = user?.name || user?.email?.split('@')[0] || 'Taxpayer';
  const userInitial = userName.charAt(0).toUpperCase();

  const navLinkClasses = ({ isActive }) =>
    `group relative flex w-full items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-all duration-150 select-none no-underline ${
      isActive
        ? 'bg-brand-600/25 text-white font-semibold border-l-2 border-accent-400 shadow-2xs'
        : 'text-slate-300 hover:text-white hover:bg-slate-800/70'
    } ${isCollapsed ? 'justify-center px-2' : ''}`;

  const subNavLinkClasses = ({ isActive }) =>
    `block py-1.5 px-2.5 rounded-md text-xs transition-colors duration-150 select-none no-underline ${isActive
      ? 'bg-brand-600/25 text-accent-300 font-semibold'
      : 'text-slate-300 hover:text-white hover:bg-slate-800/50'
    }`;

  return (
    <>
      {/* Mobile Backdrop */}
      {isOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-950/60 backdrop-blur-sm lg:hidden transition-opacity"
          onClick={onClose}
          aria-hidden="true"
        />
      )}

      {/* Main Sidebar Shell */}
      <aside
        className={`fixed top-0 bottom-0 left-0 z-40 bg-slate-950 border-r border-slate-800/80 flex flex-col transition-all duration-200 select-none lg:sticky lg:top-0 lg:h-screen lg:shrink-0 ${isOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
          } ${isCollapsed ? 'w-[72px]' : 'w-64'}`}
      >
        {/* Brand Header */}
        <div className="h-14 px-4 border-b border-slate-800/80 flex items-center justify-between shrink-0">
          <Link
            to="/dashboard"
            className="flex items-center gap-2.5 no-underline group overflow-hidden"
            title="Go to CandidTax Dashboard"
          >
            <div className="w-8 h-8 rounded-lg bg-gradient-to-tr from-brand-800 via-brand-700 to-accent-600 flex items-center justify-center text-white font-bold text-xs shadow-xs border border-brand-400/30 shrink-0">
              CT
            </div>
            {!isCollapsed && (
              <div className="flex flex-col leading-tight overflow-hidden">
                <span className="font-bold text-white text-sm tracking-tight group-hover:text-accent-300 transition-colors">
                  CandidTax
                </span>
                <span className="text-[11px] text-slate-400 font-medium tracking-wide">
                  Enterprise GST
                </span>
              </div>
            )}
          </Link>

          {/* Desktop Collapse Toggle */}
          <button
            type="button"
            onClick={() => setIsCollapsed(!isCollapsed)}
            className="hidden lg:flex min-h-8 min-w-8 items-center justify-center rounded-md text-slate-400 hover:text-white hover:bg-slate-800/80 transition cursor-pointer"
            title={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-label={isCollapsed ? 'Expand navigation sidebar' : 'Collapse navigation sidebar'}
          >
            <ChevronLeft
              className={`w-4 h-4 transition-transform duration-200 ${isCollapsed ? 'rotate-180' : ''
                }`}
            />
          </button>

          {/* Mobile Close Button */}
          <button
            type="button"
            className="lg:hidden min-h-9 min-w-9 flex items-center justify-center rounded-md text-slate-300 hover:text-white hover:bg-slate-800 transition cursor-pointer"
            onClick={onClose}
            aria-label="Close navigation menu"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Navigation */}
        <div className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
          {/* SECTION: OVERVIEW */}
          <div>
            {!isCollapsed && (
              <div className="px-2 mb-1.5 text-[11px] font-semibold tracking-wider uppercase text-slate-400">
                Overview
              </div>
            )}
            <div className="space-y-1">
              <NavLink
                to="/dashboard"
                className={navLinkClasses}
                title={isCollapsed ? 'Dashboard' : undefined}
                aria-label="Dashboard"
              >
                <LayoutDashboard className="w-4 h-4 shrink-0 text-slate-400 group-hover:text-white" />
                {!isCollapsed && <span>Dashboard</span>}
              </NavLink>

              <NavLink
                to="/cfo"
                className={navLinkClasses}
                title={isCollapsed ? 'CFO Executive Summary' : undefined}
                aria-label="CFO Summary"
              >
                <Briefcase className="w-4 h-4 shrink-0 text-slate-400 group-hover:text-white" />
                {!isCollapsed && <span>CFO Summary</span>}
              </NavLink>

              <NavLink
                to="/taxpayer-search"
                className={navLinkClasses}
                title={isCollapsed ? 'Taxpayer Search' : undefined}
                aria-label="Taxpayer Search"
              >
                <Search className="w-4 h-4 shrink-0 text-slate-400 group-hover:text-white" />
                {!isCollapsed && <span>Taxpayer Search</span>}
              </NavLink>
            </div>
          </div>

          {/* SECTION: BUSINESS */}
          <div>
            {!isCollapsed && (
              <div className="px-2 mb-1.5 text-[11px] font-semibold tracking-wider uppercase text-slate-400">
                Business
              </div>
            )}
            <div className="space-y-1">
              <NavLink
                to="/customers"
                className={navLinkClasses}
                title={isCollapsed ? 'Customers' : undefined}
                aria-label="Customers"
              >
                <Users className="w-4 h-4 shrink-0 text-slate-400 group-hover:text-white" />
                {!isCollapsed && <span>Customers</span>}
              </NavLink>

              <NavLink
                to="/items"
                className={navLinkClasses}
                title={isCollapsed ? 'Items & HSN' : undefined}
                aria-label="Items & HSN"
              >
                <Package className="w-4 h-4 shrink-0 text-slate-400 group-hover:text-white" />
                {!isCollapsed && <span>Items &amp; HSN</span>}
              </NavLink>

              {/* Sales Sub-group */}
              {!isCollapsed ? (
                <div>
                  <button
                    type="button"
                    aria-expanded={salesExpanded}
                    onClick={() => setSalesExpanded(!salesExpanded)}
                    className="w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium text-slate-400 hover:text-slate-100 hover:bg-slate-800/60 transition cursor-pointer select-none"
                  >
                    <div className="flex items-center gap-2.5">
                      <Receipt className="w-4 h-4 text-slate-400" />
                      <span>Sales</span>
                    </div>
                    {salesExpanded ? (
                      <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
                    )}
                  </button>

                  {salesExpanded && (
                    <div className="ml-7 mt-1 pl-2.5 border-l border-slate-800 space-y-1">
                      <NavLink to="/sales/invoices" className={subNavLinkClasses}>
                        Invoices
                      </NavLink>
                      <NavLink to="/sales/credit-notes" className={subNavLinkClasses}>
                        Credit Notes
                      </NavLink>
                    </div>
                  )}
                </div>
              ) : (
                <NavLink
                  to="/sales/invoices"
                  className={navLinkClasses}
                  title="Sales Invoices"
                  aria-label="Sales Invoices"
                >
                  <Receipt className="w-4 h-4 shrink-0" />
                </NavLink>
              )}

              {/* Purchases Sub-group */}
              {!isCollapsed ? (
                <div>
                  <button
                    type="button"
                    aria-expanded={purchasesExpanded}
                    onClick={() => setPurchasesExpanded(!purchasesExpanded)}
                    className="w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium text-slate-400 hover:text-slate-100 hover:bg-slate-800/60 transition cursor-pointer select-none"
                  >
                    <div className="flex items-center gap-2.5">
                      <ShoppingCart className="w-4 h-4 text-slate-400" />
                      <span>Purchases</span>
                    </div>
                    {purchasesExpanded ? (
                      <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
                    )}
                  </button>

                  {purchasesExpanded && (
                    <div className="ml-7 mt-1 pl-2.5 border-l border-slate-800 space-y-1">
                      <NavLink to="/purchases/bills" className={subNavLinkClasses}>
                        Bills
                      </NavLink>
                      <NavLink to="/purchases/expenses" className={subNavLinkClasses}>
                        Expenses
                      </NavLink>
                    </div>
                  )}
                </div>
              ) : (
                <NavLink
                  to="/purchases/bills"
                  className={navLinkClasses}
                  title="Purchase Bills"
                  aria-label="Purchase Bills"
                >
                  <ShoppingCart className="w-4 h-4 shrink-0" />
                </NavLink>
              )}
            </div>
          </div>

          {/* SECTION: GST COMPLIANCE */}
          <div>
            {!isCollapsed && (
              <div className="px-2 mb-1.5 text-[11px] font-semibold tracking-wider uppercase text-slate-400">
                GST Compliance
              </div>
            )}
            <div className="space-y-1">
              {!isCollapsed ? (
                <div>
                  <button
                    type="button"
                    aria-expanded={returnsExpanded}
                    onClick={() => setReturnsExpanded(!returnsExpanded)}
                    className="w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium text-slate-300 hover:text-white hover:bg-slate-800/60 transition cursor-pointer select-none"
                  >
                    <div className="flex items-center gap-2.5">
                      <Landmark className="w-4 h-4 text-slate-400" />
                      <span>GST Returns</span>
                    </div>
                    {returnsExpanded ? (
                      <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
                    )}
                  </button>

                  {returnsExpanded && (
                    <div className="ml-7 mt-1 pl-2.5 border-l border-slate-800 space-y-1">
                      <NavLink to="/returns" end className={subNavLinkClasses}>
                        Return Hub
                      </NavLink>
                      <NavLink to="/returns/gst-eco" className={subNavLinkClasses}>
                        GST(eco)
                      </NavLink>
                      <NavLink to="/returns/summary" className={subNavLinkClasses}>
                        Return Summary
                      </NavLink>
                      <NavLink to="/returns/filing-history" className={subNavLinkClasses}>
                        Filing History
                      </NavLink>
                      <NavLink to="/notices" className={subNavLinkClasses}>
                        Notices &amp; Alerts
                      </NavLink>
                    </div>
                  )}
                </div>
              ) : (
                <NavLink
                  to="/returns"
                  className={navLinkClasses}
                  title="GST Return Hub"
                  aria-label="GST Return Hub"
                >
                  <Landmark className="w-4 h-4 shrink-0" />
                </NavLink>
              )}
            </div>
          </div>

          {/* SECTION: DATA & TOOLS */}
          <div>
            {!isCollapsed && (
              <div className="px-2 mb-1.5 text-[11px] font-semibold tracking-wider uppercase text-slate-400">
                Data &amp; Reports
              </div>
            )}
            <div className="space-y-1">
              <NavLink
                to="/excel-import"
                className={navLinkClasses}
                title={isCollapsed ? 'Excel Import' : undefined}
                aria-label="Excel Import"
              >
                <UploadCloud className="w-4 h-4 shrink-0 text-slate-400 group-hover:text-white" />
                {!isCollapsed && <span>Excel Import</span>}
              </NavLink>

              <NavLink
                to="/reports"
                className={navLinkClasses}
                title={isCollapsed ? 'Reports & Registers' : undefined}
                aria-label="Reports & Registers"
              >
                <BarChart3 className="w-4 h-4 shrink-0 text-slate-400 group-hover:text-white" />
                {!isCollapsed && <span>Reports &amp; Registers</span>}
              </NavLink>
            </div>
          </div>

          {/* SECTION: PLATFORM OWNER (SUPER ADMIN) */}
          {user?.isSuperAdmin && (
            <div>
              {!isCollapsed && (
                <div className="px-2 mb-1.5 text-[10px] font-extrabold tracking-wider uppercase text-amber-400 flex items-center gap-1.5">
                  <Crown className="w-3.5 h-3.5 text-amber-400" />
                  <span>Platform Owner</span>
                </div>
              )}
              <div className="space-y-1">
                <NavLink
                  to="/admin"
                  title={isCollapsed ? 'SaaS Control Deck' : undefined}
                  aria-label="SaaS Control Deck"
                  className={({ isActive }) =>
                    `group relative flex w-full items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-bold transition-all duration-150 select-none no-underline ${
                      isActive
                        ? 'bg-amber-400/20 text-amber-300 border border-amber-400/40 shadow-xs'
                        : 'text-amber-200/80 hover:text-amber-100 hover:bg-amber-500/10'
                    } ${isCollapsed ? 'justify-center px-2' : ''}`
                  }
                >
                  <Crown className="w-4 h-4 shrink-0 text-amber-400" />
                  {!isCollapsed && <span>SaaS Control Deck</span>}
                </NavLink>
              </div>
            </div>
          )}

          {/* SECTION: WORKSPACE / SETTINGS */}
          <div>
            {!isCollapsed && (
              <div className="px-2 mb-1.5 text-[11px] font-semibold tracking-wider uppercase text-slate-400">
                Workspace
              </div>
            )}
            <div className="space-y-1">
              <NavLink
                to="/pricing"
                className={navLinkClasses}
                title={isCollapsed ? 'Plans & Billing' : undefined}
                aria-label="Plans & Billing"
              >
                <Sparkles className="w-4 h-4 shrink-0 text-amber-400" />
                {!isCollapsed && <span>Plans &amp; Billing</span>}
              </NavLink>

              <NavLink
                to="/settings"
                className={navLinkClasses}
                title={isCollapsed ? 'Settings' : undefined}
                aria-label="Settings"
              >
                <Settings className="w-4 h-4 shrink-0 text-slate-400 group-hover:text-white" />
                {!isCollapsed && <span>Settings</span>}
              </NavLink>
            </div>
          </div>
        </div>

        {/* Bottom Workspace & User Card */}
        <div className="p-3 border-t border-slate-800/80 bg-slate-950/80 shrink-0">
          <div
            className={`flex items-center gap-2.5 p-2 rounded-lg bg-slate-900/60 border border-slate-800/80 ${isCollapsed ? 'justify-center' : ''
              }`}
          >
            <div className="w-7 h-7 rounded-md bg-brand-700 flex items-center justify-center text-white font-bold text-xs shrink-0 shadow-xs">
              {userInitial}
            </div>

            {!isCollapsed && (
              <div className="flex-1 min-w-0">
                <div className="text-xs font-semibold text-slate-200 truncate">
                  {userName}
                </div>
                <div className="flex items-center gap-1.5 mt-0.5">
                  <StatusBadge status={role} size="xs" />
                  {user?.gstin && (
                    <span className="text-[11px] font-mono text-slate-300 truncate">
                      {String(user.gstin).slice(0, 7)}...
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}
