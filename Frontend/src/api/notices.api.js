import client from './client';
import { runDeduplicatedRequest, invalidateRequestCache } from './requestDedupe';

function getActiveWorkspaceCacheKey() {
  if (typeof window === 'undefined') return 'default';
  try {
    return String(localStorage.getItem('active_workspace_id') || 'default').trim() || 'default';
  } catch {
    return 'default';
  }
}

/**
 * Fetch GST portal orders & notices list via TaxPro Notice API v1.0 (NOTCELIST).
 * Uses in-flight deduplication and a 5-minute client cache unless forceSync is true.
 *
 * @param {object} [params]
 * @param {string} [params.date] - Optional single-date filter; omitted to fetch TaxPro's default notice list
 * @param {boolean} [params.forceSync] - Bypass client & backend caches
 */
export const getNoticeList = (params = {}) => {
  const cleanDate = params?.date ? String(params.date).trim() : '';
  const forceSync = Boolean(params?.forceSync);
  const wsKey = getActiveWorkspaceCacheKey();
  const dedupeKey = `notices:list:${wsKey}:${cleanDate || 'ALL'}`;

  const cleanParams = {};
  if (cleanDate) {
    cleanParams.date = cleanDate;
  }
  if (forceSync) {
    cleanParams.forceSync = 'true';
    invalidateRequestCache(`notices:list:${wsKey}:`);
  }

  return runDeduplicatedRequest(
    dedupeKey,
    () => client.get('/notices', { params: cleanParams }),
    { ttlMs: forceSync ? 0 : 5 * 60 * 1000 }
  ).then((res) => {
    if (res && res.portalConnected === false) {
      invalidateRequestCache(dedupeKey);
    }
    return res;
  });
};

/**
 * Fetch full details for a specific GST portal notice via TaxPro Notice API v1.0 (NOTCEDETAILS).
 * Uses in-flight deduplication and a 15-minute client cache unless forceSync is true.
 *
 * @param {string} refid - Notice Reference ID returned by NOTCELIST (or entered manually)
 * @param {object} [params]
 * @param {boolean} [params.forceSync] - Bypass client & backend caches
 */
export const getNoticeDetails = (refid, params = {}) => {
  const cleanRefId = String(refid ?? '').trim();
  const forceSync = Boolean(params?.forceSync);
  const wsKey = getActiveWorkspaceCacheKey();
  const dedupeKey = `notices:detail:${wsKey}:${cleanRefId}`;

  const cleanParams = { refid: cleanRefId };
  if (forceSync) {
    cleanParams.forceSync = 'true';
    invalidateRequestCache(dedupeKey);
  }

  return runDeduplicatedRequest(
    dedupeKey,
    () => client.get('/notices/details', { params: cleanParams }),
    { ttlMs: forceSync ? 0 : 15 * 60 * 1000 }
  );
};
