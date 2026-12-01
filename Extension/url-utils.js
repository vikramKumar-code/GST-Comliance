'use strict';

(function attachUrlUtils(root) {
  const DEFAULT_API_BASE = 'http://localhost:4000/api';
  const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

  function isLocalHostname(hostname) {
    return LOCAL_HOSTNAMES.has(String(hostname || '').trim().toLowerCase());
  }

  function isGstPortalHostname(hostname) {
    const host = String(hostname || '').trim().toLowerCase();
    return (
      host === 'gst.gov.in' ||
      host.endsWith('.gst.gov.in') ||
      host === 'gstefiling.co.in' ||
      host.endsWith('.gstefiling.co.in')
    );
  }

  function normalizeApiBase(rawUrl) {
    const trimmed = String(rawUrl == null ? '' : rawUrl).trim();
    if (!trimmed) return DEFAULT_API_BASE;

    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(
        'Enter a valid Backend URL starting with https:// (or http://localhost:4000/api for local dev).'
      );
    }

    if (parsed.username || parsed.password) {
      throw new Error('Backend URL must not contain an embedded username or password.');
    }

    if (parsed.protocol === 'https:') {
      // Production HTTPS URLs are allowed for any host.
    } else if (parsed.protocol === 'http:') {
      if (!isLocalHostname(parsed.hostname)) {
        throw new Error(
          'Production Backend URL must use https:// (http:// is only allowed for localhost / 127.0.0.1).'
        );
      }
    } else {
      throw new Error(
        'Unsupported URL protocol. Use https:// for production or http://localhost:4000/api for local dev.'
      );
    }

    let path = parsed.pathname.replace(/\/+$/, '');
    if (!path || path === '/') {
      path = '/api';
    } else if (!path.endsWith('/api')) {
      path = `${path}/api`;
    }

    return `${parsed.origin}${path}`;
  }

  function getOriginPermissionCandidates(rawUrl) {
    const normalized = normalizeApiBase(rawUrl);
    const parsed = new URL(normalized);
    const exactOrigin = `${parsed.origin}/*`;
    if (parsed.port) {
      return [exactOrigin, `${parsed.protocol}//${parsed.hostname}/*`];
    }
    return [exactOrigin];
  }

  function suggestApiBaseFromTabUrl(tabUrl, tabTitle = '') {
    if (!tabUrl || typeof tabUrl !== 'string') return null;

    let parsed;
    try {
      parsed = new URL(tabUrl);
    } catch {
      return null;
    }

    if (parsed.protocol !== 'https:') return null;
    if (isLocalHostname(parsed.hostname) || isGstPortalHostname(parsed.hostname)) return null;

    const looksLikeCandidTax =
      /candidtax/i.test(String(tabTitle || '')) || /candidtax/i.test(parsed.hostname);
    if (!looksLikeCandidTax) return null;

    return `${parsed.origin}/api`;
  }

  const exported = {
    DEFAULT_API_BASE,
    isLocalHostname,
    isGstPortalHostname,
    normalizeApiBase,
    getOriginPermissionCandidates,
    suggestApiBaseFromTabUrl
  };

  if (root && typeof root === 'object') {
    root.CandidTaxUrlUtils = exported;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);

