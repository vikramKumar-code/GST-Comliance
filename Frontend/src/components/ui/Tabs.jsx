import { useId } from 'react';

/**
 * Accessible Fintech Tabs suite with keyboard arrow navigation and Navy Blue tokens
 */
export function Tabs({
  tabs = [],
  activeTab,
  onChange,
  variant = 'underline', // 'underline' | 'pills'
  ariaLabel = 'Section tabs',
  className = '',
}) {
  const baseId = useId();

  const handleKeyDown = (e, currentIndex) => {
    if (tabs.length === 0) return;
    let nextIdx = null;
    if (e.key === 'ArrowRight') nextIdx = (currentIndex + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (currentIndex - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;

    if (nextIdx !== null) {
      e.preventDefault();
      const target = tabs[nextIdx];
      if (target) {
        onChange?.(target.id);
        document.getElementById(`${baseId}-tab-${nextIdx}`)?.focus();
      }
    }
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`flex items-center gap-1 overflow-x-auto ${
        variant === 'underline'
          ? 'border-b border-slate-200'
          : 'p-1 bg-slate-100 rounded-xl border border-slate-200/80'
      } ${className}`}
    >
      {tabs.map((tab, idx) => {
        const isActive = activeTab === tab.id;
        const tabTabIndex = isActive ? 0 : -1;

        if (variant === 'pills') {
          return (
            <button
              key={tab.id}
              id={`${baseId}-tab-${idx}`}
              type="button"
              role="tab"
              aria-selected={isActive}
              tabIndex={tabTabIndex}
              onClick={() => onChange(tab.id)}
              onKeyDown={(e) => handleKeyDown(e, idx)}
              className={`flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-lg transition-all duration-150 whitespace-nowrap cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-600/30 ${
                isActive
                  ? 'bg-white text-brand-900 shadow-xs font-semibold border border-slate-200/80'
                  : 'text-slate-600 hover:text-slate-900 hover:bg-white/50 border border-transparent'
              }`}
            >
              {tab.icon && <span className="shrink-0">{tab.icon}</span>}
              <span>{tab.label}</span>
              {tab.badge !== undefined && (
                <span
                  className={`text-[11px] px-1.5 py-0.5 rounded-full font-mono leading-none ${
                    isActive
                      ? 'bg-brand-50 text-brand-800 border border-brand-200/70'
                      : 'bg-slate-200/80 text-slate-600'
                  }`}
                >
                  {tab.badge}
                </span>
              )}
            </button>
          );
        }

        // Underline style (default)
        return (
          <button
            key={tab.id}
            id={`${baseId}-tab-${idx}`}
            type="button"
            role="tab"
            aria-selected={isActive}
            tabIndex={tabTabIndex}
            onClick={() => onChange(tab.id)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={`relative flex items-center gap-2 px-3.5 py-2.5 text-xs font-medium transition-colors duration-150 whitespace-nowrap cursor-pointer select-none border-b-2 -mb-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-600/30 ${
              isActive
                ? 'border-brand-700 text-brand-800 font-semibold'
                : 'border-transparent text-slate-500 hover:text-slate-800 hover:border-slate-300'
            }`}
          >
            {tab.icon && <span className="shrink-0">{tab.icon}</span>}
            <span>{tab.label}</span>
            {tab.badge !== undefined && (
              <span
                className={`text-[11px] px-1.5 py-0.5 rounded-full font-mono leading-none ${
                  isActive
                    ? 'bg-brand-50 text-brand-800'
                    : 'bg-slate-100 text-slate-600'
                }`}
              >
                {tab.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export default Tabs;
