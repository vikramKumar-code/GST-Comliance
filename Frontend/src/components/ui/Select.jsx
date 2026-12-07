import { forwardRef } from 'react';
import { ChevronDown } from 'lucide-react';

/**
 * Modern fintech Select component
 */
export const Select = forwardRef(function Select(
  {
    label,
    error,
    helperText,
    id,
    options = [],
    children,
    disabled = false,
    required = false,
    className = '',
    containerClassName = '',
    ...props
  },
  ref
) {
  const selectId = id || (label ? label.toLowerCase().replace(/[^a-z0-9]+/g, '-') : undefined);

  return (
    <div className={`w-full ${containerClassName}`}>
      {label && (
        <label
          htmlFor={selectId}
          className="block text-xs font-semibold text-slate-700 mb-1.5"
        >
          {label}
          {required && <span className="text-rose-600 ml-0.5" aria-hidden="true">*</span>}
        </label>
      )}

      <div className="relative flex items-center">
        <select
          ref={ref}
          id={selectId}
          required={required}
          disabled={disabled}
          aria-invalid={Boolean(error)}
          className={`w-full appearance-none text-xs font-normal text-slate-900 bg-white rounded-lg border transition-all duration-150 focus-visible:outline-none disabled:bg-slate-50 disabled:text-slate-400 disabled:cursor-not-allowed pl-3 pr-8 py-2 ${
            error
              ? 'border-rose-400 focus-visible:border-rose-500 focus-visible:ring-2 focus-visible:ring-rose-500/15'
              : 'border-slate-300 hover:border-slate-400 focus-visible:border-brand-700 focus-visible:ring-2 focus-visible:ring-brand-600/15'
          } ${className}`}
          {...props}
        >
          {options.length > 0
            ? options.map((opt) => (
                <option key={opt.value ?? opt} value={opt.value ?? opt}>
                  {opt.label ?? opt}
                </option>
              ))
            : children}
        </select>

        <span className="absolute inset-y-0 right-0 pr-2.5 flex items-center pointer-events-none text-slate-400">
          <ChevronDown className="w-3.5 h-3.5" />
        </span>
      </div>

      {error ? (
        <p className="mt-1 text-[11px] font-medium text-rose-600">{error}</p>
      ) : helperText ? (
        <p className="mt-1 text-[11px] text-slate-500">{helperText}</p>
      ) : null}
    </div>
  );
});

export default Select;
