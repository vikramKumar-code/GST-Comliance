'use strict';

if (!globalThis.CandidTaxUrlUtils) {
  if (typeof importScripts === 'function') {
    importScripts('url-utils.js');
  } else if (typeof require === 'function') {
    require('./url-utils');
  }
}

const {
  DEFAULT_API_BASE,
  normalizeApiBase,
  getOriginPermissionCandidates
} = globalThis.CandidTaxUrlUtils;

const STORAGE_KEY = 'candidtax_ext_state';
const REQUEST_TIMEOUT_MS = 15000;

function safeStoredApiBase(rawUrl) {
  try {
    return normalizeApiBase(rawUrl);
  } catch {
    return DEFAULT_API_BASE;
  }
}

function buildApiUrlUpdate(rawUrl, fallbackState = {}) {
  if (rawUrl === undefined) {
    return {
      apiBaseUrl: safeStoredApiBase(fallbackState.apiBaseUrl),
      hasCustomApiBase: Boolean(fallbackState.hasCustomApiBase)
    };
  }
  const hasInput = rawUrl !== null && String(rawUrl).trim() !== '';
  const normalized = normalizeApiBase(rawUrl);
  return {
    apiBaseUrl: normalized,
    hasCustomApiBase: hasInput
  };
}

async function loadState() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const current = stored?.[STORAGE_KEY] || {};
  return {
    apiBaseUrl: safeStoredApiBase(current.apiBaseUrl),
    hasCustomApiBase: Boolean(current.hasCustomApiBase),
    token: current.token || '',
    user: current.user || null,
    activeWorkspaceId: current.activeWorkspaceId || '',
    workspaces: Array.isArray(current.workspaces) ? current.workspaces : [],
    lastSyncedAt: current.lastSyncedAt || null
  };
}

async function saveState(partial) {
  const prev = await loadState();
  const next = { ...prev, ...partial };
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

async function apiRequest(path, options = {}, overrideState = null) {
  const state = overrideState || (await loadState());
  const apiBase = normalizeApiBase(state.apiBaseUrl);
  const url = `${apiBase}${path.startsWith('/') ? path : `/${path}`}`;

  const headers = {
    Accept: 'application/json',
    ...(options.headers || {})
  };
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  if (state.activeWorkspaceId) {
    headers['X-Workspace-Id'] = state.activeWorkspaceId;
  }

  if (typeof chrome !== 'undefined' && chrome.permissions?.contains) {
    const candidates = getOriginPermissionCandidates(apiBase);
    let hasPermission = false;
    for (const pattern of candidates) {
      try {
        if (await chrome.permissions.contains({ origins: [pattern] })) {
          hasPermission = true;
          break;
        }
      } catch {
        // Try remaining pattern candidates
      }
    }
    if (!hasPermission) {
      throw new Error(
        `Site access is not granted for ${new URL(apiBase).origin}. Open the CandidTax extension popup and click Save or Connect to allow access.`
      );
    }
  }

  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : REQUEST_TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timerId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  let res;
  try {
    res = await fetch(url, {
      method: options.method || 'GET',
      credentials: 'include',
      headers,
      signal: controller ? controller.signal : undefined,
      body: options.body ? JSON.stringify(options.body) : undefined
    });
  } catch (networkErr) {
    if (networkErr?.name === 'AbortError') {
      throw new Error(
        `Request to CandidTax server (${apiBase}) timed out after ${Math.round(timeoutMs / 1000)}s.`
      );
    }
    throw new Error(
      `Cannot reach CandidTax server at ${apiBase}. Verify the URL, grant site access in the extension popup, and check Backend CORS/status. (${networkErr.message})`
    );
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = {};
  }

  if (!res.ok) {
    if (res.status === 401 && state.token) {
      await saveState({ token: '', user: null });
    }
    throw new Error(data?.message || data?.error || `Request failed (${res.status})`);
  }

  return data;
}

async function refreshNotices(stateOverride = null) {
  const state = stateOverride || (await loadState());
  if (!state.token && !state.user) {
    return { notices: [] };
  }
  return apiRequest('/notices/department', { method: 'GET' }, state);
}

async function pairWithExtensionEndpoint(apiBaseUrl) {
  const prevState = await loadState();
  const urlUpdate = buildApiUrlUpdate(apiBaseUrl, prevState);
  const baseState = await saveState(urlUpdate);
  const data = await apiRequest('/auth/extension-token', { method: 'POST' }, {
    ...baseState,
    token: baseState.token || ''
  });

  const workspaces = Array.isArray(data.workspaces) ? data.workspaces : [];
  const nextWorkspaceId =
    data.activeWorkspaceId ||
    workspaces.find((w) => w.isCurrent)?.id ||
    workspaces[0]?.id ||
    '';

  const nextState = await saveState({
    ...urlUpdate,
    token: data.token,
    user: data.user || null,
    workspaces,
    activeWorkspaceId: nextWorkspaceId,
    lastSyncedAt: new Date().toISOString()
  });

  let notices = [];
  if (nextWorkspaceId) {
    try {
      const listRes = await refreshNotices(nextState);
      notices = listRes?.notices || [];
    } catch {
      notices = [];
    }
  }

  return { state: nextState, notices };
}

function mapChromeCookiesForGstPortal(rawCookies) {
  if (!Array.isArray(rawCookies)) return [];
  const out = [];
  const seen = new Set();

  for (const c of rawCookies) {
    if (!c || typeof c !== 'object') continue;
    const rawName = String(c.name || '');
    const rawValue = String(c.value || '');
    if (/[\r\n;\0]/.test(rawName) || /[\r\n;\0]/.test(rawValue)) continue;
    const name = rawName.trim();
    const value = rawValue.trim();
    const domain = String(c.domain || '').trim().toLowerCase();
    if (!name || !value) continue;
    if (domain !== 'gst.gov.in' && !domain.endsWith('.gst.gov.in')) continue;

    const path = String(c.path || '/').trim() || '/';
    const key = `${name}@${domain}${path}`;
    if (seen.has(key)) continue;
    seen.add(key);

    let sameSite;
    if (c.sameSite === 'strict') sameSite = 'Strict';
    else if (c.sameSite === 'lax') sameSite = 'Lax';
    else if (c.sameSite === 'no_restriction') sameSite = 'None';

    out.push({
      name,
      value,
      domain,
      path,
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
      ...(sameSite ? { sameSite } : {}),
      ...(typeof c.expirationDate === 'number' && c.expirationDate > 0
        ? { expires: Math.floor(c.expirationDate) }
        : {})
    });

    if (out.length >= 100) break;
  }

  return out;
}

async function captureAndSyncGstCookies(overrideState = null, options = {}) {
  const state = overrideState || (await loadState());
  if (!state.token || !state.activeWorkspaceId) {
    throw new Error('Connect CandidTax and select a client workspace before syncing GST Portal cookies.');
  }

  if (typeof chrome === 'undefined' || !chrome.cookies?.getAll) {
    throw new Error('Chrome cookies API is unavailable. Reload the CandidTax extension and grant cookies permission.');
  }

  const rawCookies = await chrome.cookies.getAll({ domain: 'gst.gov.in' });
  const cookies = mapChromeCookiesForGstPortal(rawCookies);

  if (cookies.length === 0) {
    throw new Error(
      'No active gst.gov.in session cookies found. Log into services.gst.gov.in in Chrome first, then retry.'
    );
  }

  const body = {
    workspaceId: state.activeWorkspaceId,
    cookies
  };
  if (typeof options.portalUsername === 'string' && options.portalUsername.trim()) {
    body.portalUsername = options.portalUsername.trim();
  }

  const res = await apiRequest('/auth/extension-portal-cookies', {
    method: 'POST',
    body
  }, state);

  const syncedAt = res?.syncedAt || new Date().toISOString();
  const updatedWorkspaces = (state.workspaces || []).map((w) =>
    String(w.id) === String(state.activeWorkspaceId)
      ? { ...w, portalCookiesSynced: true }
      : w
  );
  const nextState = await saveState({
    workspaces: updatedWorkspaces,
    lastPortalCookieSyncAt: syncedAt
  });

  return {
    syncedCount: res?.cookieCount || cookies.length,
    syncedAt,
    state: nextState
  };
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    const { type, payload = {} } = message || {};

    if (type === 'GET_STATE') {
      const state = await loadState();
      let notices = [];
      if (state.token && state.activeWorkspaceId) {
        try {
          const listRes = await refreshNotices(state);
          notices = listRes?.notices || [];
        } catch {
          notices = [];
        }
      }
      sendResponse({ ok: true, state, notices });
      return;
    }

    if (type === 'SET_API_BASE') {
      const current = await loadState();
      const state = await saveState(buildApiUrlUpdate(payload.apiBaseUrl, current));
      sendResponse({ ok: true, state });
      return;
    }

    if (type === 'PAIR_FROM_COOKIE') {
      const res = await pairWithExtensionEndpoint(payload.apiBaseUrl);
      sendResponse({ ok: true, ...res });
      return;
    }

    if (type === 'LOGIN_WITH_PASSWORD') {
      const current = await loadState();
      const state = await saveState(buildApiUrlUpdate(payload.apiBaseUrl, current));
      await apiRequest('/auth/login', {
        method: 'POST',
        body: {
          email: String(payload.email || '').trim(),
          password: String(payload.password || '')
        }
      }, { ...state, token: '' });

      const paired = await pairWithExtensionEndpoint(payload.apiBaseUrl);
      sendResponse({ ok: true, ...paired });
      return;
    }

    if (type === 'SWITCH_WORKSPACE') {
      const nextWorkspaceId = String(payload.workspaceId || '').trim();
      const current = await loadState();
      if (!nextWorkspaceId) {
        throw new Error('Workspace ID is required.');
      }
      await apiRequest('/auth/switch-workspace', {
        method: 'POST',
        body: { workspaceId: nextWorkspaceId }
      }, { ...current, activeWorkspaceId: nextWorkspaceId });

      const workspaces = (current.workspaces || []).map((w) => ({
        ...w,
        isCurrent: String(w.id) === nextWorkspaceId
      }));
      const nextState = await saveState({
        activeWorkspaceId: nextWorkspaceId,
        workspaces
      });
      const listRes = await refreshNotices(nextState);
      sendResponse({ ok: true, state: nextState, notices: listRes?.notices || [] });
      return;
    }

    if (type === 'GET_NOTICES') {
      const listRes = await refreshNotices();
      sendResponse({ ok: true, notices: listRes?.notices || [] });
      return;
    }

    if (type === 'SYNC_NOTICES') {
      const notices = Array.isArray(payload.notices) ? payload.notices : [];
      if (notices.length === 0) {
        throw new Error('No notices provided to import.');
      }
      const res = await apiRequest('/notices/department/import-portal', {
        method: 'POST',
        body: { notices }
      });
      await saveState({ lastSyncedAt: new Date().toISOString() });
      sendResponse({ ok: true, result: res });
      return;
    }

    if (type === 'SYNC_GST_PORTAL_COOKIES') {
      const synced = await captureAndSyncGstCookies(null, payload);
      sendResponse({ ok: true, ...synced });
      return;
    }

    if (type === 'SAVE_REPLY_ARN') {
      const { noticeId, replyArn, status, replyFormType, drc03Arn } = payload;
      if (!noticeId) {
        throw new Error('Select a notice first.');
      }
      const body = {
        status: status || 'REPLIED'
      };
      if (replyArn !== undefined) body.replyArn = String(replyArn).trim();
      if (replyFormType) body.replyFormType = String(replyFormType).trim();
      if (drc03Arn) body.drc03Arn = String(drc03Arn).trim();

      const res = await apiRequest(`/notices/department/${noticeId}`, {
        method: 'PATCH',
        body
      });
      const listRes = await refreshNotices();
      sendResponse({ ok: true, notice: res.notice, notices: listRes?.notices || [] });
      return;
    }

    if (type === 'LOGOUT') {
      const state = await saveState({
        token: '',
        user: null,
        workspaces: [],
        activeWorkspaceId: ''
      });
      sendResponse({ ok: true, state });
      return;
    }

    throw new Error(`Unsupported extension message: ${type}`);
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || 'Unknown extension error' });
  });

  return true;
});
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    STORAGE_KEY,
    REQUEST_TIMEOUT_MS,
    safeStoredApiBase,
    buildApiUrlUpdate,
    loadState,
    saveState,
    apiRequest,
    pairWithExtensionEndpoint,
    mapChromeCookiesForGstPortal,
    captureAndSyncGstCookies
  };
}

