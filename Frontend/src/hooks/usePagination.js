import { useState, useMemo, useCallback } from 'react';
import { ITEMS_PER_PAGE } from '../utils/returnHelpers';

/**
 * Custom hook for client-side pagination with stable callback references.
 */
export function usePagination(items = [], itemsPerPage = ITEMS_PER_PAGE) {
  const [currentPage, setCurrentPage] = useState(1);

  const totalItems = Array.isArray(items) ? items.length : 0;
  const totalPages = Math.max(1, Math.ceil(totalItems / itemsPerPage));
  const safeCurrentPage = Math.min(Math.max(1, currentPage), totalPages);

  const paginatedItems = useMemo(() => {
    if (!Array.isArray(items)) return [];
    const startIndex = (safeCurrentPage - 1) * itemsPerPage;
    return items.slice(startIndex, startIndex + itemsPerPage);
  }, [items, safeCurrentPage, itemsPerPage]);

  const hasNextPage = safeCurrentPage < totalPages;
  const hasPrevPage = safeCurrentPage > 1;

  const goToPage = useCallback(
    (page) => {
      const pageNum = Number(page);
      if (Number.isNaN(pageNum)) return;
      setCurrentPage(Math.min(Math.max(1, pageNum), totalPages));
    },
    [totalPages]
  );

  const nextPage = useCallback(() => {
    setCurrentPage((p) => (p < totalPages ? p + 1 : p));
  }, [totalPages]);

  const prevPage = useCallback(() => {
    setCurrentPage((p) => (p > 1 ? p - 1 : p));
  }, []);

  const resetPage = useCallback(() => {
    setCurrentPage(1);
  }, []);

  return {
    currentPage: safeCurrentPage,
    setCurrentPage,
    totalPages,
    totalItems,
    pageSize: itemsPerPage,
    paginatedItems,
    goToPage,
    nextPage,
    prevPage,
    hasNextPage,
    hasPrevPage,
    resetPage,
  };
}

export default usePagination;
