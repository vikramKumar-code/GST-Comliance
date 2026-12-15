import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from './Button';

/**
 * Consistent FinTech table pagination footer bar.
 */
export function TablePagination({
  currentPage = 1,
  totalPages = 1,
  totalItems = 0,
  pageSize = 25,
  onPrev,
  onNext,
  hasPrevPage = false,
  hasNextPage = false,
  itemLabel = 'records',
}) {
  if (totalItems <= 0) return null;

  const startItem = (currentPage - 1) * pageSize + 1;
  const endItem = Math.min(currentPage * pageSize, totalItems);

  return (
    <div className="px-3.5 py-2.5 border-t border-surface-border bg-slate-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-slate-600">
      <div>
        Showing <span className="font-semibold text-slate-900 tabular-nums">{startItem}</span>–
        <span className="font-semibold text-slate-900 tabular-nums">{endItem}</span> of{' '}
        <span className="font-semibold text-slate-900 tabular-nums">{totalItems}</span> {itemLabel}
      </div>
      {totalPages > 1 && (
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onPrev}
            disabled={!hasPrevPage}
            aria-label="Previous page"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
            <span>Previous</span>
          </Button>
          <span className="px-2 font-medium text-slate-700 tabular-nums">
            Page {currentPage} of {totalPages}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onNext}
            disabled={!hasNextPage}
            aria-label="Next page"
          >
            <span>Next</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </Button>
        </div>
      )}
    </div>
  );
}

export default TablePagination;

