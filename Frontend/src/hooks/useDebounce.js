import { useState, useEffect } from 'react';

/**
 * Debounces rapidly changing values (such as search inputs or date range filters)
 * to avoid unnecessary API calls or expensive list filtering on every keystroke.
 */
export function useDebouncedValue(value, delay = 300) {
  const [debouncedValue, setDebouncedValue] = useState(value);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedValue(value);
    }, delay);

    return () => {
      window.clearTimeout(timer);
    };
  }, [value, delay]);

  return debouncedValue;
}

export default useDebouncedValue;

