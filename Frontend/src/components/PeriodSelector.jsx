import { useEffect, useMemo, useRef } from 'react';
import {
  getCurrentIstPeriod,
  getLastMonthPeriod,
  isValidPeriod,
  isFuturePeriod
} from '../utils/validators';

const MONTHS = [
  { value: '01', label: 'January' },
  { value: '02', label: 'February' },
  { value: '03', label: 'March' },
  { value: '04', label: 'April' },
  { value: '05', label: 'May' },
  { value: '06', label: 'June' },
  { value: '07', label: 'July' },
  { value: '08', label: 'August' },
  { value: '09', label: 'September' },
  { value: '10', label: 'October' },
  { value: '11', label: 'November' },
  { value: '12', label: 'December' }
];

/**
 * IST-aware Period Selector.
 *
 * Emits MMYYYY.
 * Future periods are blocked.
 * Current period is allowed by default, but shown with warning.
 *
 * Props:
 * - selectedPeriod: string MMYYYY
 * - onPeriodChange: (period: string) => void
 * - allowCurrentPeriod: boolean, default true
 * - autoCorrectInvalidPeriod: boolean, default true
 * - minYear: number, default 2018
 */
export default function PeriodSelector({
  selectedPeriod,
  onPeriodChange,
  allowCurrentPeriod = true,
  autoCorrectInvalidPeriod = true,
  minYear = 2018
}) {
  const onPeriodChangeRef = useRef(onPeriodChange);

  useEffect(() => {
    onPeriodChangeRef.current = onPeriodChange;
  }, [onPeriodChange]);

  /* ------------------------------------------------------------------------ */
  /* IST current/fallback periods                                             */
  /* ------------------------------------------------------------------------ */

  const currentPeriod = useMemo(() => getCurrentIstPeriod(), []);
  const fallbackPeriod = useMemo(() => getLastMonthPeriod(), []);

  const currentYear = Number(currentPeriod.slice(2));
  const currentMonth = currentPeriod.slice(0, 2);

  /* ------------------------------------------------------------------------ */
  /* Validation helper                                                        */
  /* ------------------------------------------------------------------------ */

  const isAllowedPeriod = useMemo(() => {
    return (value) => {
      const period = String(value || '').trim();

      if (!isValidPeriod(period)) {
        return false;
      }

      if (!allowCurrentPeriod && period === currentPeriod) {
        return false;
      }

      return true;
    };
  }, [allowCurrentPeriod, currentPeriod]);

  /* ------------------------------------------------------------------------ */
  /* Active period                                                            */
  /* ------------------------------------------------------------------------ */

  const activePeriod = useMemo(() => {
    return isAllowedPeriod(selectedPeriod)
      ? String(selectedPeriod).trim()
      : fallbackPeriod;
  }, [selectedPeriod, fallbackPeriod, isAllowedPeriod]);

  const selectedMonth = activePeriod.slice(0, 2);
  const selectedYear = activePeriod.slice(2, 6);

  /* ------------------------------------------------------------------------ */
  /* Auto-correct invalid/future/disallowed parent period                     */
  /* ------------------------------------------------------------------------ */

  const correctionRef = useRef(null);

  useEffect(() => {
    const hasSelectedPeriod = Boolean(selectedPeriod);
    const invalidOrDisallowed =
      hasSelectedPeriod && !isAllowedPeriod(selectedPeriod);

    if (!autoCorrectInvalidPeriod || !invalidOrDisallowed) {
      correctionRef.current = null;
      return;
    }

    if (correctionRef.current === fallbackPeriod) {
      return;
    }

    correctionRef.current = fallbackPeriod;
    onPeriodChangeRef.current?.(fallbackPeriod);
  }, [
    selectedPeriod,
    autoCorrectInvalidPeriod,
    fallbackPeriod,
    isAllowedPeriod
  ]);

  /* ------------------------------------------------------------------------ */
  /* Year list                                                                */
  /* ------------------------------------------------------------------------ */

  const years = useMemo(() => {
    const set = new Set();

    const safeMinYear = Math.min(Number(minYear) || 2018, currentYear);

    for (let y = currentYear; y >= safeMinYear; y -= 1) {
      set.add(String(y));
    }

    // Include selected year if parent passed an older valid period.
    if (selectedYear && /^\d{4}$/.test(selectedYear)) {
      set.add(selectedYear);
    }

    return Array.from(set).sort((a, b) => Number(b) - Number(a));
  }, [currentYear, minYear, selectedYear]);

  /* ------------------------------------------------------------------------ */
  /* Candidate resolver                                                       */
  /* ------------------------------------------------------------------------ */

  const resolveCandidate = (candidate) => {
    const period = String(candidate || '').trim();

    if (!isValidPeriod(period)) {
      return null;
    }

    if (!allowCurrentPeriod && period === currentPeriod) {
      return fallbackPeriod;
    }

    return period;
  };

  /* ------------------------------------------------------------------------ */
  /* Handlers                                                                 */
  /* ------------------------------------------------------------------------ */

  const handleMonthChange = (event) => {
    const month = event.target.value;
    const candidate = `${month}${selectedYear}`;
    const resolved = resolveCandidate(candidate);

    if (resolved) {
      onPeriodChangeRef.current?.(resolved);
    }
  };

  const handleYearChange = (event) => {
    const newYear = event.target.value;
    let candidate = `${selectedMonth}${newYear}`;

    // If selected month becomes future after year change, clamp safely.
    if (!isValidPeriod(candidate)) {
      candidate = allowCurrentPeriod ? currentPeriod : fallbackPeriod;
    }

    const resolved = resolveCandidate(candidate);

    if (resolved) {
      onPeriodChangeRef.current?.(resolved);
    }
  };

  /* ------------------------------------------------------------------------ */
  /* Render helpers                                                           */
  /* ------------------------------------------------------------------------ */

  const isCurrentPeriodSelected = activePeriod === currentPeriod;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold text-slate-600">Period:</span>

        {/* Month Dropdown */}
        <div className="inline-flex items-center">
          <label htmlFor="period-month-select" className="sr-only">
            Return Month
          </label>

          <select
            id="period-month-select"
            className="text-xs font-medium text-slate-900 bg-white border border-slate-300 hover:border-slate-400 focus-visible:outline-none focus-visible:border-brand-700 focus-visible:ring-2 focus-visible:ring-brand-600/15 rounded-lg px-2.5 py-1.5 min-w-[140px] shadow-2xs transition-colors cursor-pointer"
            value={selectedMonth}
            onChange={handleMonthChange}
            aria-describedby="period-selector-help"
          >
            {MONTHS.map((m) => {
              const periodForMonth = `${m.value}${selectedYear}`;
              const future = isFuturePeriod(periodForMonth);
              const isCurrent =
                m.value === currentMonth && selectedYear === String(currentYear);

              const disabled = future || (!allowCurrentPeriod && isCurrent);

              const suffix = future
                ? ' (Future)'
                : isCurrent
                  ? ' (Current)'
                  : '';

              return (
                <option
                  key={m.value}
                  value={m.value}
                  disabled={disabled}
                >
                  {m.label}
                  {suffix}
                </option>
              );
            })}
          </select>
        </div>

        {/* Year Dropdown */}
        <div className="inline-flex items-center">
          <label htmlFor="period-year-select" className="sr-only">
            Return Year
          </label>

          <select
            id="period-year-select"
            className="text-xs font-mono font-medium text-slate-900 bg-white border border-slate-300 hover:border-slate-400 focus-visible:outline-none focus-visible:border-brand-700 focus-visible:ring-2 focus-visible:ring-brand-600/15 rounded-lg px-2.5 py-1.5 min-w-[100px] shadow-2xs transition-colors cursor-pointer"
            value={selectedYear}
            onChange={handleYearChange}
            aria-describedby="period-selector-help"
          >
            {years.map((y) => (
              <option key={y} value={y}>
                {y}
                {y === String(currentYear) ? ' (Current)' : ''}
              </option>
            ))}
          </select>
        </div>

        {!isCurrentPeriodSelected && (
          <span
            id="period-selector-help"
            className="text-[11px] text-slate-500 hidden md:inline"
          >
            Tax Period: <strong className="font-mono text-slate-700">{activePeriod}</strong>
          </span>
        )}
      </div>

      {/* Warning for open period */}
      {isCurrentPeriodSelected && (
        <p
          id="period-selector-help"
          className="text-[11px] font-medium text-amber-700 mb-0 leading-snug"
        >
          Current month is still open; filing before month-end may omit upcoming invoices.
        </p>
      )}
    </div>
  );
}