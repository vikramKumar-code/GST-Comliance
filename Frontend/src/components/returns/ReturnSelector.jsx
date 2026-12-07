import { memo } from 'react';
import { TrendingUp, ArrowDownLeft, Scale, Coins } from 'lucide-react';
import { formatCurrency } from '../../utils/format';

/**
 * Return type selector cards for GSTR-1, GSTR-2B, GSTR-3B, and GSTR-2X (TCS/TDS)
 */
export const ReturnSelector = memo(function ReturnSelector({
  selectedReturn,
  onSelectReturn,
  g1InvoiceCount = 0,
  g2bCount = 0,
  g2bTotalTax = 0,
  isG1Filed = false,
  isG3bFiled = false,
  isG1Ready = false,
  isG3bReady = false,
  isG2xFiled = false,
  g2xCount = 0,
  g3bNetCash = null,
}) {
  const returnKeys = ['gstr1', 'gstr2b', 'gstr3b', 'gstr2x'];
  const handleCardKeyDown = (e, currentKey) => {
    const idx = returnKeys.indexOf(currentKey);
    if (idx < 0) return;
    let nextIdx = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') nextIdx = (idx + 1) % returnKeys.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') nextIdx = (idx - 1 + returnKeys.length) % returnKeys.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = returnKeys.length - 1;
    if (nextIdx !== null) {
      e.preventDefault();
      const nextKey = returnKeys[nextIdx];
      onSelectReturn?.(nextKey);
      document.getElementById(`return-radio-${nextKey}`)?.focus();
    }
  };

  return (
    <div
      role="radiogroup"
      aria-label="Select GST return type"
      className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3"
    >
      {/* GSTR-1 Card */}
      <button
        id="return-radio-gstr1"
        type="button"
        role="radio"
        aria-checked={selectedReturn === 'gstr1'}
        tabIndex={selectedReturn === 'gstr1' ? 0 : -1}
        onClick={() => onSelectReturn('gstr1')}
        onKeyDown={(e) => handleCardKeyDown(e, 'gstr1')}
        className={`relative group w-full p-3.5 rounded-2xl border transition-all duration-200 cursor-pointer text-left flex items-center justify-between overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-600/40 ${selectedReturn === 'gstr1'
          ? 'bg-gradient-to-r from-brand-800 via-brand-700 to-brand-800 border-brand-800 text-white shadow-md ring-2 ring-brand-600/30 translate-y-[-1px]'
          : 'bg-white hover:bg-brand-50/40 border-slate-200 hover:border-brand-300 text-slate-800 hover:shadow-xs'
          }`}
      >
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 transition-transform duration-200 group-hover:scale-105 ${selectedReturn === 'gstr1'
              ? 'bg-white/20 text-white backdrop-blur-xs'
              : 'bg-indigo-50 text-indigo-600 border border-indigo-100'
              }`}
          >
            <TrendingUp className="w-4 h-4" />
          </div>
          <div className="truncate">
            <span
              className={`text-sm font-bold block leading-tight ${selectedReturn === 'gstr1' ? 'text-white' : 'text-slate-900'
                }`}
            >
              GSTR-1
            </span>
            <span
              className={`text-[11px] font-medium leading-none block truncate mt-0.5 ${selectedReturn === 'gstr1' ? 'text-indigo-100' : 'text-slate-500'
                }`}
            >
              Outward Supplies
            </span>
          </div>
        </div>
        <span
          className={`text-xs font-mono font-bold px-2.5 py-1 rounded-lg shrink-0 ml-2 transition-colors ${isG1Filed
            ? selectedReturn === 'gstr1' ? 'bg-emerald-500 text-white shadow-xs' : 'bg-emerald-100 text-emerald-800 border border-emerald-300'
            : isG1Ready
              ? selectedReturn === 'gstr1' ? 'bg-amber-300 text-slate-900 shadow-xs' : 'bg-amber-100 text-amber-800 border border-amber-300'
              : selectedReturn === 'gstr1'
                ? 'bg-white text-indigo-700 shadow-xs'
                : 'bg-indigo-50 text-indigo-700 border border-indigo-200/80'
            }`}
        >
          {isG1Filed ? 'Filed ✅' : isG1Ready ? 'Draft Saved 📋' : `${g1InvoiceCount} Invoices`}
        </span>
      </button>

      {/* GSTR-2B Card */}
      <button
        id="return-radio-gstr2b"
        type="button"
        role="radio"
        aria-checked={selectedReturn === 'gstr2b'}
        tabIndex={selectedReturn === 'gstr2b' ? 0 : -1}
        onClick={() => onSelectReturn('gstr2b')}
        onKeyDown={(e) => handleCardKeyDown(e, 'gstr2b')}
        className={`relative group w-full p-3.5 rounded-2xl border transition-all duration-200 cursor-pointer text-left flex items-center justify-between overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-600/40 ${selectedReturn === 'gstr2b'
          ? 'bg-gradient-to-r from-accent-700 via-accent-600 to-emerald-700 border-accent-700 text-white shadow-md ring-2 ring-accent-500/30 translate-y-[-1px]'
          : 'bg-white hover:bg-accent-50/40 border-slate-200 hover:border-accent-300 text-slate-800 hover:shadow-xs'
          }`}
      >
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 transition-transform duration-200 group-hover:scale-105 ${selectedReturn === 'gstr2b'
              ? 'bg-white/20 text-white backdrop-blur-xs'
              : 'bg-emerald-50 text-emerald-600 border border-emerald-100'
              }`}
          >
            <ArrowDownLeft className="w-4 h-4" />
          </div>
          <div className="truncate">
            <span
              className={`text-sm font-bold block leading-tight ${selectedReturn === 'gstr2b' ? 'text-white' : 'text-slate-900'
                }`}
            >
              GSTR-2B
            </span>
            <span
              className={`text-[11px] font-medium leading-none block truncate mt-0.5 ${selectedReturn === 'gstr2b' ? 'text-emerald-100' : 'text-slate-500'
                }`}
            >
              Inward ITC Statement
            </span>
          </div>
        </div>
        <span
          className={`text-xs font-mono font-bold px-2.5 py-1 rounded-lg shrink-0 ml-2 transition-colors ${selectedReturn === 'gstr2b'
            ? 'bg-white text-emerald-800 shadow-xs'
            : 'bg-emerald-50 text-emerald-700 border border-emerald-200/80'
            }`}
        >
          {g2bCount > 0 ? `${g2bCount} Bills` : `${formatCurrency(g2bTotalTax)} ITC`}
        </span>
      </button>

      {/* GSTR-3B Card */}
      <button
        id="return-radio-gstr3b"
        type="button"
        role="radio"
        aria-checked={selectedReturn === 'gstr3b'}
        tabIndex={selectedReturn === 'gstr3b' ? 0 : -1}
        onClick={() => onSelectReturn('gstr3b')}
        onKeyDown={(e) => handleCardKeyDown(e, 'gstr3b')}
        className={`relative group w-full p-3.5 rounded-2xl border transition-all duration-200 cursor-pointer text-left flex items-center justify-between overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-600/40 ${selectedReturn === 'gstr3b'
          ? 'bg-gradient-to-r from-purple-700 via-indigo-700 to-brand-900 border-purple-700 text-white shadow-md ring-2 ring-purple-500/30 translate-y-[-1px]'
          : 'bg-white hover:bg-purple-50/40 border-slate-200 hover:border-purple-300 text-slate-800 hover:shadow-xs'
          }`}
      >
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 transition-transform duration-200 group-hover:scale-105 ${selectedReturn === 'gstr3b'
              ? 'bg-white/20 text-white backdrop-blur-xs'
              : 'bg-purple-50 text-purple-600 border border-purple-100'
              }`}
          >
            <Scale className="w-4 h-4" />
          </div>
          <div className="truncate">
            <span
              className={`text-sm font-bold block leading-tight ${selectedReturn === 'gstr3b' ? 'text-white' : 'text-slate-900'
                }`}
            >
              GSTR-3B
            </span>
            <span
              className={`text-[11px] font-medium leading-none block truncate mt-0.5 ${selectedReturn === 'gstr3b' ? 'text-purple-100' : 'text-slate-500'
                }`}
            >
              Monthly Tax Summary
            </span>
          </div>
        </div>
        <span
          className={`text-xs font-mono font-bold px-2.5 py-1 rounded-lg shrink-0 ml-2 transition-colors ${isG3bFiled
            ? selectedReturn === 'gstr3b' ? 'bg-emerald-500 text-white shadow-xs' : 'bg-emerald-100 text-emerald-800 border border-emerald-300'
            : isG3bReady
              ? selectedReturn === 'gstr3b' ? 'bg-amber-300 text-slate-900 shadow-xs' : 'bg-amber-100 text-amber-800 border border-amber-300'
              : selectedReturn === 'gstr3b'
                ? 'bg-white text-purple-800 shadow-xs'
                : 'bg-purple-50 text-purple-700 border border-purple-200/80'
            }`}
        >
          {isG3bFiled
            ? 'Filed ✅'
            : isG3bReady
              ? 'Offset Done 📋'
              : g3bNetCash !== null && g3bNetCash !== undefined
                ? `Cash: ${formatCurrency(g3bNetCash)}`
                : 'Ready to Sync'}
        </span>
      </button>

      {/* GSTR-2X Card (TCS / TDS Credit Received) */}
      <button
        id="return-radio-gstr2x"
        type="button"
        role="radio"
        aria-checked={selectedReturn === 'gstr2x'}
        tabIndex={selectedReturn === 'gstr2x' ? 0 : -1}
        onClick={() => onSelectReturn('gstr2x')}
        onKeyDown={(e) => handleCardKeyDown(e, 'gstr2x')}
        className={`relative group w-full p-3.5 rounded-2xl border transition-all duration-200 cursor-pointer text-left flex items-center justify-between overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-600/40 ${selectedReturn === 'gstr2x'
          ? 'bg-gradient-to-r from-amber-600 via-orange-600 to-amber-700 border-amber-600 text-white shadow-md ring-2 ring-amber-400/30 translate-y-[-1px]'
          : 'bg-white hover:bg-amber-50/40 border-slate-200 hover:border-amber-300 text-slate-800 hover:shadow-xs'
          }`}
      >
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 transition-transform duration-200 group-hover:scale-105 ${selectedReturn === 'gstr2x'
              ? 'bg-white/20 text-white backdrop-blur-xs'
              : 'bg-amber-50 text-amber-600 border border-amber-100'
              }`}
          >
            <Coins className="w-4 h-4" />
          </div>
          <div className="truncate">
            <span
              className={`text-sm font-bold block leading-tight ${selectedReturn === 'gstr2x' ? 'text-white' : 'text-slate-900'
                }`}
            >
              GSTR-2X
            </span>
            <span
              className={`text-[11px] font-medium leading-none block truncate mt-0.5 ${selectedReturn === 'gstr2x' ? 'text-amber-100' : 'text-slate-500'
                }`}
            >
              TCS / TDS Credit
            </span>
          </div>
        </div>
        <span
          className={`text-xs font-mono font-bold px-2.5 py-1 rounded-lg shrink-0 ml-2 transition-colors ${isG2xFiled
            ? selectedReturn === 'gstr2x' ? 'bg-emerald-500 text-white shadow-xs' : 'bg-emerald-100 text-emerald-800 border border-emerald-300'
            : selectedReturn === 'gstr2x'
              ? 'bg-white text-amber-800 shadow-xs'
              : 'bg-amber-50 text-amber-800 border border-amber-200/80'
            }`}
        >
          {isG2xFiled ? 'Filed ✅' : g2xCount > 0 ? `${g2xCount} Rec` : 'On Click'}
        </span>
      </button>
    </div>
  );
});

export default ReturnSelector;


