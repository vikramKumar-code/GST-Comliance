/**
 * Lightweight in-flight request deduplication & short-TTL read cache for the
 * browser client. Prevents React StrictMode double-mounts and multi-hook bursts
 * from firing duplicate paid TaxPro API requests.
 */
const inFlightRequests = new Map();
const responseCache = new Map();
let cacheGeneration = 0;

export function runDeduplicatedRequest(key, fetcher, { ttlMs = 0, sessionKey = null } = {}) {
  const reqGeneration = cacheGeneration;

  if (sessionKey && typeof window !== 'undefined' && window.sessionStorage) {
    try {
      const raw = sessionStorage.getItem(sessionKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.expiresAt === 'number' && Date.now() < parsed.expiresAt && parsed.data) {
          return Promise.resolve(parsed.data);
        }
        sessionStorage.removeItem(sessionKey);
      }
    } catch {
      // Ignore storage read errors
    }
  }

  if (ttlMs > 0) {
    const cached = responseCache.get(key);
    if (cached && Date.now() < cached.expiresAt) {
      return Promise.resolve(cached.data);
    }
    responseCache.delete(key);
  }

  if (inFlightRequests.has(key)) {
    return inFlightRequests.get(key);
  }

  const promise = Promise.resolve()
    .then(() => fetcher())
    .then((data) => {
      if (reqGeneration === cacheGeneration && ttlMs > 0 && data !== undefined && data !== null) {
        responseCache.set(key, { data, expiresAt: Date.now() + ttlMs });
      }
      if (reqGeneration === cacheGeneration && sessionKey && ttlMs > 0 && data && typeof window !== 'undefined' && window.sessionStorage) {
        try {
          sessionStorage.setItem(sessionKey, JSON.stringify({ data, expiresAt: Date.now() + ttlMs }));
        } catch {
          // Ignore storage quota errors
        }
      }
      return data;
    })
    .finally(() => {
      if (inFlightRequests.get(key) === promise) {
        inFlightRequests.delete(key);
      }
    });

  inFlightRequests.set(key, promise);
  return promise;
}

export function invalidateRequestCache(prefix = '') {
  if (!prefix) {
    cacheGeneration += 1;
    inFlightRequests.clear();
    responseCache.clear();
  } else {
    for (const key of responseCache.keys()) {
      if (key.startsWith(prefix)) {
        responseCache.delete(key);
      }
    }
  }

  if (typeof window !== 'undefined' && window.sessionStorage) {
    try {
      const storagePrefix = prefix ? `api_cache_${prefix}` : 'api_cache_';
      const keys = Object.keys(sessionStorage);
      for (const k of keys) {
        if (k.startsWith(storagePrefix)) {
          sessionStorage.removeItem(k);
        }
      }
    } catch {
      // Ignore storage cleanup errors
    }
  }
}

