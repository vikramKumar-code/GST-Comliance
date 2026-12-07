import client from './client';
import { runDeduplicatedRequest } from './requestDedupe';

/**
 * Fetch GSTR-1 vs GSTR-3B tax comparison report for a period
 * @param {string} period MMYYYY format (e.g. "092026")
 */
export const getGstrComparison = async (period) => {
  const keyPeriod = String(period || '').trim() || 'CURRENT';
  return runDeduplicatedRequest(
    `report:gstr-comparison:${keyPeriod}`,
    () => client.get('/reports/gstr-comparison', { params: { period } }),
    { ttlMs: 30 * 1000 }
  );
};

/**
 * Fetch Outward Sales Register for a date range
 * @param {Object} params { from?: string, to?: string }
 */
export const getSalesRegister = async (params = {}) => {
  return client.get('/reports/sales-register', {
    params,
  });
};

/**
 * Fetch Inward Purchase Register for a date range
 * @param {Object} params { from?: string, to?: string }
 */
export const getPurchaseRegister = async (params = {}) => {
  return client.get('/reports/purchase-register', {
    params,
  });
};
