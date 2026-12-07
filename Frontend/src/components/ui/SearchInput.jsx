import { Search, X } from 'lucide-react';

/**
 * Clean SearchInput with leading search icon and quick clear button.
 */
export function SearchInput({
  value = '',
  onChange,
  onClear,
  placeholder = 'Search...',
  ariaLabel = 'Search records',
  className = '',
  inputClassName = '',
  size = 'md',
}) {
  const heightCls = size === 'sm' ? 'h-9 text-xs' : 'h-10 text-sm';

  return (
    <div className={`relative ${className}`}>
      <Search
        className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
        aria-hidden="true"
      />
      <input
        type="text"
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className={`w-full ${heightCls} pl-9 ${
          value ? 'pr-8' : 'pr-3'
        } rounded-lg border border-surface-border bg-white text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-brand-500/20 focus:border-brand-600 transition-colors ${inputClassName}`}
      />
      {value && (
        <button
          type="button"
          onClick={() => {
            if (onClear) {
              onClear();
            } else if (onChange) {
              onChange({ target: { value: '' } });
            }
          }}
          aria-label="Clear search"
          className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}

export default SearchInput;

