import { useId } from 'react';

/**
 * Accessible SegmentedControl / RadioGroup for mutually exclusive options.
 * Renders role="radiogroup" + role="radio" with aria-checked and Arrow-key navigation.
 * Supports two visual layouts:
 * - variant="segmented" (default): compact pill bar for toggles (Monthly/Quarterly, B2B/B2C, Local/Portal)
 * - variant="cards": structured radio cards with description/badge (Note Nature, Import Module, Filing Mode)
 */
export function SegmentedControl({
  options = [],
  value,
  onChange,
  ariaLabel = 'Options',
  variant = 'segmented',
  size = 'md',
  disabled = false,
  className = '',
  name,
}) {
  const generatedId = useId();
  const groupName = name || generatedId;

  const handleKeyDown = (e, currentIndex) => {
    if (disabled || options.length === 0) return;

    let nextIndex = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      nextIndex = (currentIndex + 1) % options.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      nextIndex = (currentIndex - 1 + options.length) % options.length;
    } else if (e.key === 'Home') {
      e.preventDefault();
      nextIndex = 0;
    } else if (e.key === 'End') {
      e.preventDefault();
      nextIndex = options.length - 1;
    }

    if (nextIndex !== null) {
      // Skip disabled options
      let tries = 0;
      while (options[nextIndex]?.disabled && tries < options.length) {
        nextIndex =
          e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'End'
            ? (nextIndex - 1 + options.length) % options.length
            : (nextIndex + 1) % options.length;
        tries += 1;
      }
      const nextOpt = options[nextIndex];
      if (nextOpt && !nextOpt.disabled) {
        onChange?.(nextOpt.value);
        const btn = document.getElementById(`${groupName}-opt-${nextIndex}`);
        btn?.focus();
      }
    }
  };

  if (variant === 'cards') {
    return (
      <div
        role="radiogroup"
        aria-label={ariaLabel}
        className={`grid grid-cols-1 sm:grid-cols-2 gap-2.5 ${className}`}
      >
        {options.map((opt, idx) => {
          const isSelected = value === opt.value;
          const isDisabled = disabled || opt.disabled;
          const activeClasses =
            opt.activeTone === 'amber'
              ? 'border-amber-500 bg-amber-50/70 text-amber-950 ring-2 ring-amber-500/20'
              : opt.activeTone === 'teal'
              ? 'border-accent-600 bg-accent-50/70 text-accent-950 ring-2 ring-accent-500/20'
              : 'border-brand-700 bg-brand-50/70 text-brand-950 ring-2 ring-brand-600/20';

          return (
            <button
              key={String(opt.value)}
              id={`${groupName}-opt-${idx}`}
              type="button"
              role="radio"
              aria-checked={isSelected}
              disabled={isDisabled}
              tabIndex={isSelected || (!options.some((o) => o.value === value) && idx === 0) ? 0 : -1}
              onClick={() => !isDisabled && onChange?.(opt.value)}
              onKeyDown={(e) => handleKeyDown(e, idx)}
              className={`group text-left p-3 rounded-xl border transition-all duration-150 cursor-pointer flex items-start gap-3 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-600/40 ${
                isSelected
                  ? `${activeClasses} shadow-xs`
                  : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50/70'
              }`}
            >
              {/* Radio Indicator Dot */}
              <span
                aria-hidden="true"
                className={`mt-0.5 w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 transition-colors ${
                  isSelected
                    ? opt.activeTone === 'amber'
                      ? 'border-amber-600 bg-amber-600'
                      : opt.activeTone === 'teal'
                      ? 'border-accent-600 bg-accent-600'
                      : 'border-brand-700 bg-brand-700'
                    : 'border-slate-300 bg-white group-hover:border-slate-400'
                }`}
              >
                {isSelected && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
              </span>

              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold flex items-center gap-1.5 truncate">
                    {opt.icon && <span className="shrink-0">{opt.icon}</span>}
                    <span>{opt.label}</span>
                  </span>
                  {opt.badge !== undefined && (
                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded-md bg-white/80 border border-slate-200 text-slate-700 shrink-0">
                      {opt.badge}
                    </span>
                  )}
                </div>
                {opt.description && (
                  <p className="text-[11px] text-slate-500 mt-0.5 leading-snug mb-0">
                    {opt.description}
                  </p>
                )}
              </div>
            </button>
          );
        })}
      </div>
    );
  }

  const sizeStyles = {
    xs: 'px-2.5 py-1 text-[11px] gap-1',
    sm: 'px-3 py-1.5 text-xs gap-1.5',
    md: 'px-3.5 py-2 text-xs gap-2',
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={`inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-slate-100 border border-slate-200/80 ${className}`}
    >
      {options.map((opt, idx) => {
        const isSelected = value === opt.value;
        const isDisabled = disabled || opt.disabled;

        return (
          <button
            key={String(opt.value)}
            id={`${groupName}-opt-${idx}`}
            type="button"
            role="radio"
            aria-checked={isSelected}
            disabled={isDisabled}
            tabIndex={isSelected || (!options.some((o) => o.value === value) && idx === 0) ? 0 : -1}
            onClick={() => !isDisabled && onChange?.(opt.value)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={`inline-flex items-center justify-center rounded-lg font-medium whitespace-nowrap transition-all duration-150 cursor-pointer select-none disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-600/40 ${
              sizeStyles[size] || sizeStyles.md
            } ${
              isSelected
                ? 'bg-white text-brand-900 font-semibold shadow-xs border border-slate-200/80'
                : 'text-slate-600 hover:text-slate-900 hover:bg-white/50 border border-transparent'
            }`}
          >
            {opt.icon && <span className="shrink-0">{opt.icon}</span>}
            <span>{opt.label}</span>
            {opt.badge !== undefined && (
              <span
                className={`text-[11px] font-mono px-1.5 py-0.2 rounded-full ${
                  isSelected
                    ? 'bg-brand-50 text-brand-800 border border-brand-200/60'
                    : 'bg-slate-200/80 text-slate-600'
                }`}
              >
                {opt.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export default SegmentedControl;

