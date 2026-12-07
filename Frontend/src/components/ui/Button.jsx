import { forwardRef } from 'react';

/**
 * Modern fintech Button component with Navy Blue / Slate / Teal FinTech styling
 * Variants: primary, secondary, accent, outline, ghost, danger, success, fintech
 * Sizes: xs, sm, md, lg
 */
export const Button = forwardRef(function Button(
  {
    children,
    type = 'button',
    variant = 'primary',
    size = 'md',
    isLoading = false,
    disabled = false,
    leftIcon = null,
    rightIcon = null,
    className = '',
    ...props
  },
  ref
) {
  const baseClasses =
    'inline-flex items-center justify-center font-medium transition-all duration-150 select-none focus-visible:outline-none disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer';

  const variantClasses = {
    primary:
      'bg-brand-800 hover:bg-brand-900 active:bg-brand-950 text-white shadow-xs focus-visible:ring-2 focus-visible:ring-brand-600/30 border border-brand-900/20',
    fintech:
      'bg-gradient-to-r from-brand-800 to-brand-700 hover:from-brand-900 hover:to-brand-800 text-white shadow-xs focus-visible:ring-2 focus-visible:ring-brand-600/30 border border-brand-900/20',
    accent:
      'bg-accent-600 hover:bg-accent-700 active:bg-accent-800 text-white shadow-xs focus-visible:ring-2 focus-visible:ring-accent-500/30 border border-accent-700/20',
    secondary:
      'bg-slate-100 hover:bg-slate-200 active:bg-slate-300 text-slate-800 border border-slate-200/90 shadow-2xs focus-visible:ring-2 focus-visible:ring-slate-400/30',
    outline:
      'bg-white hover:bg-slate-50 active:bg-slate-100 text-slate-700 border border-slate-300 shadow-2xs focus-visible:border-brand-600 focus-visible:ring-2 focus-visible:ring-brand-600/15',
    ghost:
      'bg-transparent hover:bg-slate-100 active:bg-slate-200 text-slate-600 hover:text-slate-900 border border-transparent focus-visible:ring-2 focus-visible:ring-slate-400/25',
    danger:
      'bg-rose-600 hover:bg-rose-700 active:bg-rose-800 text-white shadow-xs border border-rose-700/20 focus-visible:ring-2 focus-visible:ring-rose-500/30',
    success:
      'bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white shadow-xs border border-emerald-700/20 focus-visible:ring-2 focus-visible:ring-emerald-500/30',
  };

  const sizeClasses = {
    xs: 'text-[11px] px-2 py-1 rounded-md gap-1',
    sm: 'text-xs px-2.5 py-1.5 rounded-lg gap-1.5',
    md: 'text-xs px-3.5 py-2 rounded-lg gap-2',
    lg: 'text-sm px-4 py-2.5 rounded-xl gap-2.5 font-semibold',
  };

  const isBtnDisabled = disabled || isLoading;

  return (
    <button
      ref={ref}
      type={type}
      disabled={isBtnDisabled}
      className={`${baseClasses} ${variantClasses[variant] || variantClasses.primary} ${sizeClasses[size] || sizeClasses.md
        } ${className}`}
      {...props}
    >
      {isLoading ? (
        <span
          className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin shrink-0"
          aria-hidden="true"
        />
      ) : (
        leftIcon && <span className="inline-flex items-center shrink-0">{leftIcon}</span>
      )}
      <span>{children}</span>
      {!isLoading && rightIcon && <span className="inline-flex items-center shrink-0">{rightIcon}</span>}
    </button>
  );
});

export default Button;
