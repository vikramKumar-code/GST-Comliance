import { useState, useEffect, useLayoutEffect, useRef, useCallback, useId } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { ChevronDown, MoreVertical } from 'lucide-react';
import { Button } from './Button';

/**
 * Accessible, portaled, viewport-aware DropdownMenu for FinTech SaaS actions.
 * Prevents clipping inside overflow-x-auto tables and supports full keyboard navigation.
 */
export function DropdownMenu({
  items = [],
  label = 'Actions',
  icon: TriggerIcon = null,
  showChevron = true,
  triggerVariant = 'button', // 'button' | 'kebab'
  variant = 'outline',
  size = 'sm',
  align = 'right',
  disabled = false,
  ariaLabel,
  className = '',
  triggerClassName = '',
  menuClassName = '',
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [coords, setCoords] = useState({ top: -9999, left: -9999, ready: false });
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const menuId = useId();
  const navigate = useNavigate();

  const visibleItems = items.filter((item) => item && !item.hidden);

  // Strip consecutive or leading/trailing dividers cleanly
  const cleanItems = visibleItems.filter((item, idx, arr) => {
    if (!item.divider) return true;
    const prev = arr[idx - 1];
    const next = arr[idx + 1];
    return Boolean(prev && !prev.divider && next);
  });

  const updatePosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    const menuEl = menuRef.current;
    if (!triggerEl || !menuEl) return;

    const triggerRect = triggerEl.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    const gap = 6;
    const pad = 12;

    let top = triggerRect.bottom + gap;
    if (top + menuRect.height > viewportH - pad && triggerRect.top - gap - menuRect.height >= pad) {
      top = triggerRect.top - gap - menuRect.height;
    } else if (top + menuRect.height > viewportH - pad) {
      top = Math.max(pad, viewportH - menuRect.height - pad);
    }

    let left =
      align === 'left'
        ? triggerRect.left
        : triggerRect.right - menuRect.width;

    if (left + menuRect.width > viewportW - pad) {
      left = viewportW - menuRect.width - pad;
    }
    if (left < pad) {
      left = pad;
    }

    setCoords({ top: Math.round(top), left: Math.round(left), ready: true });
  }, [align]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
  }, [isOpen, updatePosition, cleanItems.length]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    setCoords((prev) => ({ ...prev, ready: false }));
    if (restoreFocus) {
      requestAnimationFrame(() => {
        triggerRef.current?.focus();
      });
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return undefined;

    const handlePointerDown = (event) => {
      if (
        menuRef.current?.contains(event.target) ||
        triggerRef.current?.contains(event.target)
      ) {
        return;
      }
      closeMenu(false);
    };

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        return;
      }

      const menuEl = menuRef.current;
      if (!menuEl) return;

      const enabledItems = Array.from(
        menuEl.querySelectorAll('[role="menuitem"]:not([disabled])')
      );
      if (enabledItems.length === 0) return;

      const activeIndex = enabledItems.indexOf(document.activeElement);

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        const nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % enabledItems.length;
        enabledItems[nextIndex]?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        const prevIndex =
          activeIndex <= 0 ? enabledItems.length - 1 : activeIndex - 1;
        enabledItems[prevIndex]?.focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        enabledItems[0]?.focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        enabledItems[enabledItems.length - 1]?.focus();
      }
    };

    const handleScroll = (event) => {
      if (menuRef.current?.contains(event.target)) return;
      closeMenu(false);
    };

    const handleResize = () => updatePosition();

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleResize);

    // Focus first item when opened via keyboard or click for instant Arrow navigation
    requestAnimationFrame(() => {
      const firstItem = menuRef.current?.querySelector('[role="menuitem"]:not([disabled])');
      firstItem?.focus();
    });

    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleResize);
    };
  }, [isOpen, closeMenu, updatePosition]);

  const handleToggle = () => {
    if (disabled) return;
    if (isOpen) {
      closeMenu(false);
    } else {
      setIsOpen(true);
    }
  };

  const handleSelectItem = (item) => {
    if (item.disabled) return;
    closeMenu(false);
    if (item.onClick) {
      item.onClick();
    } else if (item.to) {
      navigate(item.to);
    }
  };

  if (cleanItems.length === 0) return null;

  return (
    <div className={`inline-flex ${className}`}>
      {triggerVariant === 'kebab' ? (
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          onClick={handleToggle}
          aria-haspopup="menu"
          aria-expanded={isOpen}
          aria-controls={isOpen ? menuId : undefined}
          title={ariaLabel || 'Row actions'}
          aria-label={ariaLabel || 'Row actions'}
          className={`inline-flex items-center justify-center w-8 h-8 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${triggerClassName}`}
        >
          <MoreVertical className="w-4 h-4" />
        </button>
      ) : (
        <Button
          ref={triggerRef}
          type="button"
          variant={variant}
          size={size}
          disabled={disabled}
          onClick={handleToggle}
          aria-haspopup="menu"
          aria-expanded={isOpen}
          aria-controls={isOpen ? menuId : undefined}
          aria-label={ariaLabel || (typeof label === 'string' ? label : 'Open menu')}
          className={triggerClassName}
        >
          {TriggerIcon && <TriggerIcon className="w-4 h-4 shrink-0" />}
          {label && <span>{label}</span>}
          {showChevron && (
            <ChevronDown
              className={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${
                isOpen ? 'rotate-180' : ''
              }`}
            />
          )}
        </Button>
      )}

      {isOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            aria-label={ariaLabel || (typeof label === 'string' ? label : 'Actions menu')}
            style={{
              top: `${coords.top}px`,
              left: `${coords.left}px`,
            }}
            className={`fixed z-[1100] min-w-[200px] max-w-[280px] rounded-xl bg-white border border-slate-200 shadow-popover py-1.5 text-slate-800 transition-opacity duration-100 ${
              coords.ready ? 'opacity-100' : 'opacity-0 pointer-events-none'
            } ${menuClassName}`}
          >
            {cleanItems.map((item, idx) => {
              if (item.divider) {
                return (
                  <div
                    key={item.id || `divider-${idx}`}
                    role="separator"
                    className="my-1 border-t border-slate-100"
                  />
                );
              }

              const ItemIcon = item.icon;
              const isDanger = Boolean(item.danger);

              return (
                <button
                  key={item.id || `${item.label}-${idx}`}
                  type="button"
                  role="menuitem"
                  disabled={Boolean(item.disabled)}
                  onClick={() => handleSelectItem(item)}
                  className={`w-full px-3 py-2 text-left text-xs font-medium flex items-center gap-2.5 transition-colors cursor-pointer focus:outline-none ${
                    item.disabled
                      ? 'opacity-45 cursor-not-allowed text-slate-400'
                      : isDanger
                      ? 'text-rose-700 hover:bg-rose-50 focus:bg-rose-50'
                      : 'text-slate-700 hover:bg-slate-50 hover:text-slate-900 focus:bg-slate-100 focus:text-slate-900'
                  }`}
                >
                  {ItemIcon && (
                    <ItemIcon
                      className={`w-3.5 h-3.5 shrink-0 ${
                        isDanger ? 'text-rose-600' : 'text-slate-500'
                      }`}
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate">{item.label}</span>
                      {item.badge && (
                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 shrink-0">
                          {item.badge}
                        </span>
                      )}
                    </div>
                    {item.description && (
                      <p className="text-[11px] text-slate-400 font-normal mt-0.5 mb-0 truncate">
                        {item.description}
                      </p>
                    )}
                  </div>
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </div>
  );
}

export default DropdownMenu;
