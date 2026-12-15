import { TrendingUp, TrendingDown } from 'lucide-react';
import Card from './Card';

/**
 * Modern Financial Metric Card supporting subtitle, variant accents, and accessible contrast.
 */
export function MetricCard({
  title,
  value,
  subvalue,
  subtitle,
  icon: Icon,
  trend,
  trendType = 'up', // 'up' | 'down' | 'neutral'
  variant = 'default', // 'default' | 'navy' | 'accent' | 'success' | 'warning' | 'danger'
  description,
  badge,
  className = '',
  onClick,
}) {
  const isClickable = Boolean(onClick);
  const resolvedSubvalue = subvalue || subtitle;

  const variantIconStyles = {
    default: 'bg-slate-50 border-slate-200/80 text-slate-600',
    navy: 'bg-brand-50 border-brand-200/80 text-brand-800',
    accent: 'bg-accent-50 border-accent-200/80 text-accent-700',
    success: 'bg-emerald-50 border-emerald-200/80 text-emerald-700',
    warning: 'bg-amber-50 border-amber-200/80 text-amber-700',
    danger: 'bg-rose-50 border-rose-200/80 text-rose-700',
  };

  const variantBorderStyles = {
    default: '',
    navy: 'border-l-4 border-l-brand-700',
    accent: 'border-l-4 border-l-accent-600',
    success: 'border-l-4 border-l-emerald-600',
    warning: 'border-l-4 border-l-amber-500',
    danger: 'border-l-4 border-l-rose-600',
  };

  return (
    <Card
      hoverable={isClickable}
      onClick={onClick}
      className={`p-4 flex flex-col justify-between ${variantBorderStyles[variant] || ''} ${
        isClickable ? 'cursor-pointer' : ''
      } ${className}`}
    >
      {/* Top Header: Title & Icon */}
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            {title}
          </span>
          {badge && <div className="mt-1">{badge}</div>}
        </div>

        {Icon && (
          <div
            className={`w-8 h-8 rounded-md border flex items-center justify-center shrink-0 ${
              variantIconStyles[variant] || variantIconStyles.default
            }`}
          >
            <Icon className="w-4 h-4" />
          </div>
        )}
      </div>

      {/* Main Metric Value */}
      <div className="mt-2.5">
        <div className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 font-mono tabular-nums break-words">
          {value}
        </div>
        {resolvedSubvalue && (
          <div className="text-xs text-slate-600 mt-0.5 leading-snug">{resolvedSubvalue}</div>
        )}
      </div>

      {/* Bottom Footer: Trend & Helper description */}
      {(trend || description) && (
        <div className="mt-3 pt-2.5 border-t border-slate-100 flex items-center justify-between gap-2 text-xs">
          {trend && (
            <div
              className={`flex items-center gap-1 font-medium ${
                trendType === 'up'
                  ? 'text-emerald-700'
                  : trendType === 'down'
                  ? 'text-rose-700'
                  : 'text-slate-600'
              }`}
            >
              {trendType === 'up' ? (
                <TrendingUp className="w-3.5 h-3.5" />
              ) : trendType === 'down' ? (
                <TrendingDown className="w-3.5 h-3.5" />
              ) : null}
              <span>{trend}</span>
            </div>
          )}

          {description && (
            <span className="text-slate-500 text-[11px] truncate">{description}</span>
          )}
        </div>
      )}
    </Card>
  );
}

export default MetricCard;
