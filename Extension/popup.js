'use strict';

const {
  DEFAULT_API_BASE,
  normalizeApiBase,
  getOriginPermissionCandidates,
  suggestApiBaseFromTabUrl
} = globalThis.CandidTaxUrlUtils;

const verifiedGrantedOrigins = new Set();

function sendMsg(type, payload = {}) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, payload }, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(res || { ok: false, error: 'Background unavailable' });
    });
  });
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showStatus(msg, isError = false) {
  const box = document.getElementById('status-box');
  if (!box) return;
  if (!msg) {
    box.className = 'status hidden';
    box.textContent = '';
    return;
  }
  box.className = `status ${isError ? 'status-error' : 'status-success'}`;
  box.textContent = msg;
}

async function checkOriginGranted(normalizedUrl) {
  const originKey = new URL(normalizedUrl).origin;
  if (!chrome?.permissions?.contains) {
    verifiedGrantedOrigins.add(originKey);
    return true;
  }

  const candidates = getOriginPermissionCandidates(normalizedUrl);
  for (const pattern of candidates) {
    try {
      const granted = await chrome.permissions.contains({ origins: [pattern] });
      if (granted) {
        verifiedGrantedOrigins.add(originKey);
        return true;
      }
    } catch {
      // Try next pattern candidate
    }
  }

  verifiedGrantedOrigins.delete(originKey);
  return false;
}

async function ensureHostPermission(normalizedUrl) {
  const originKey = new URL(normalizedUrl).origin;
  if (!chrome?.permissions?.request) {
    verifiedGrantedOrigins.add(originKey);
    return true;
  }

  if (verifiedGrantedOrigins.has(originKey)) {
    const stillGranted = await checkOriginGranted(normalizedUrl);
    if (stillGranted) return true;
  }

  const candidates = getOriginPermissionCandidates(normalizedUrl);
  for (const pattern of candidates) {
    try {
      const granted = await chrome.permissions.request({ origins: [pattern] });
      if (granted) {
        verifiedGrantedOrigins.add(originKey);
        return true;
      }
      return false;
    } catch {
      // Retry without explicit port if browser rejects port in optional origin pattern
    }
  }

  return false;
}

async function updateApiBaseHint(rawUrl, prefix = '') {
  const hintEl = document.getElementById('api-base-hint');
  if (!hintEl) return;

  let normalizedUrl;
  try {
    normalizedUrl = normalizeApiBase(rawUrl);
  } catch (err) {
    hintEl.textContent = err.message || 'Use https:// for production or http://localhost:4000/api for local dev.';
    return;
  }

  const origin = new URL(normalizedUrl).origin;
  const granted = await checkOriginGranted(normalizedUrl);
  if (prefix) {
    hintEl.textContent = `${prefix}${
      granted
        ? `site access allowed (${origin}).`
        : `click Save or Connect to allow ${origin}.`
    }`;
    return;
  }

  if (granted) {
    hintEl.textContent =
      normalizedUrl === DEFAULT_API_BASE
        ? 'Local dev ready. Enter your https://... API URL for production.'
        : `Site access allowed for ${origin}.`;
  } else {
    hintEl.textContent = `Access to ${origin} not yet allowed — click Save or Connect when ready.`;
  }
}

async function validateAndAuthorizeApiBase() {
  const apiInput = document.getElementById('api-base-input');
  const rawVal = String(apiInput?.value || '').trim();

  let normalizedUrl;
  try {
    normalizedUrl = normalizeApiBase(rawVal);
  } catch (err) {
    showStatus(err.message || 'Invalid CandidTax Backend URL.', true);
    return null;
  }

  if (apiInput) {
    apiInput.value = normalizedUrl;
  }

  const origin = new URL(normalizedUrl).origin;
  const granted = await ensureHostPermission(normalizedUrl);
  await updateApiBaseHint(normalizedUrl);
  if (!granted) {
    showStatus(
      `Chrome site access for ${origin} was not granted. Click Save or Connect and choose Allow.`,
      true
    );
    return null;
  }

  return {
    apiBaseToSave: rawVal ? normalizedUrl : '',
    normalizedUrl
  };
}

async function detectSuggestedApiBase(state) {
  if (
    state?.token ||
    state?.hasCustomApiBase ||
    (state?.apiBaseUrl && state.apiBaseUrl !== DEFAULT_API_BASE)
  ) {
    await updateApiBaseHint(document.getElementById('api-base-input')?.value || state?.apiBaseUrl);
    return;
  }

  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const activeTab = tabs?.[0];
    const suggested = suggestApiBaseFromTabUrl(activeTab?.url, activeTab?.title);
    const apiInput = document.getElementById('api-base-input');
    if (suggested && apiInput) {
      apiInput.value = suggested;
      await updateApiBaseHint(suggested, 'Detected CandidTax tab — ');
      return;
    }
  } catch {
    // Active tab metadata optional; keep default localhost URL
  }

  await updateApiBaseHint(document.getElementById('api-base-input')?.value || DEFAULT_API_BASE);
}

function renderState(state, notices = [], forceApiInput = false) {
  const apiInput = document.getElementById('api-base-input');
  const badge = document.getElementById('conn-badge');
  const loggedOutView = document.getElementById('logged-out-view');
  const loggedInView = document.getElementById('logged-in-view');
  const wsSelect = document.getElementById('workspace-select');
  const portalUserLine = document.getElementById('portal-user-line');
  const noticeCount = document.getElementById('notice-count');
  const listEl = document.getElementById('notices-list');

  if (apiInput && (forceApiInput || !apiInput.value)) {
    apiInput.value = state?.apiBaseUrl || DEFAULT_API_BASE;
  }

  const connected = Boolean(state?.token);
  if (badge) {
    badge.className = `badge ${connected ? 'badge-on' : 'badge-off'}`;
    badge.textContent = connected
      ? `Connected (${state.user?.name || state.user?.email || 'CA Session'})`
      : 'Not Connected';
  }

  loggedOutView.classList.toggle('hidden', connected);
  loggedInView.classList.toggle('hidden', !connected);

  if (!connected) return;

  const workspaces = state.workspaces || [];
  wsSelect.innerHTML = workspaces
    .map(
      (w) =>
        `<option value="${escapeHtml(w.id)}" ${
          String(w.id) === String(state.activeWorkspaceId) ? 'selected' : ''
        }>${escapeHtml(w.name)}${w.gstin ? ` (${escapeHtml(w.gstin)})` : ' (No GSTIN)'}</option>`
    )
    .join('');

  const activeWs = workspaces.find((w) => String(w.id) === String(state.activeWorkspaceId));
  portalUserLine.textContent = activeWs?.gstPortalUsername
    ? `Saved Portal Username: ${activeWs.gstPortalUsername}`
    : 'No GST Portal username stored on this workspace.';

  const portalCookieLine = document.getElementById('portal-cookie-line');
  if (portalCookieLine) {
    portalCookieLine.textContent = activeWs?.portalCookiesSynced
      ? 'GST Portal cookies synced for Table 6.1 zero-tax RPA fallback.'
      : 'Log into gst.gov.in in Chrome and click above to sync session cookies for Table 6.1 RPA.';
  }

  if (Array.isArray(notices)) {
    noticeCount.textContent = String(notices.length);
    if (notices.length === 0) {
      listEl.innerHTML = '<div class="hint">No officer notices recorded yet for this client.</div>';
    } else {
      listEl.innerHTML = notices
        .map(
          (n) => `
            <div class="notice-item">
              <div class="notice-top">
                <span>${escapeHtml(n.formType)} • ${escapeHtml(n.noticeNumber)}</span>
                <span>${escapeHtml(n.status)}</span>
              </div>
              <div class="notice-sub">
                ${escapeHtml(n.subject)}${n.replyDraft ? ' • Draft ready' : ''}
              </div>
            </div>
          `
        )
        .join('');
    }
  }
}

async function init() {
  const res = await sendMsg('GET_STATE');
  if (res.ok) {
    renderState(res.state, res.notices || [], true);
  }
  await detectSuggestedApiBase(res?.ok ? res.state : null);

  document.getElementById('open-gst-btn').addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://services.gst.gov.in/services/login' });
  });

  document.getElementById('api-base-input').addEventListener('input', (e) => {
    updateApiBaseHint(e.target.value);
  });

  document.getElementById('save-url-btn').addEventListener('click', async () => {
    const authUrl = await validateAndAuthorizeApiBase();
    if (!authUrl) return;

    const saved = await sendMsg('SET_API_BASE', { apiBaseUrl: authUrl.apiBaseToSave });
    if (!saved.ok) {
      showStatus(saved.error || 'Could not update URL.', true);
      return;
    }

    if (saved.state?.token) {
      const refreshed = await sendMsg('GET_STATE');
      if (refreshed.ok) {
        renderState(refreshed.state, refreshed.notices || [], true);
      } else {
        renderState(saved.state, [], true);
      }
    } else {
      renderState(saved.state, [], true);
    }

    await updateApiBaseHint(saved.state?.apiBaseUrl);
    showStatus('Backend URL updated.');
  });

  document.getElementById('pair-cookie-btn').addEventListener('click', async () => {
    const authUrl = await validateAndAuthorizeApiBase();
    if (!authUrl) return;

    showStatus('Pairing with your open CandidTax session...');
    const resPair = await sendMsg('PAIR_FROM_COOKIE', { apiBaseUrl: authUrl.apiBaseToSave });
    if (!resPair.ok) {
      showStatus(
        `${resPair.error}. Log into CandidTax in Chrome first, or use Email & Password below.`,
        true
      );
      return;
    }
    renderState(resPair.state, resPair.notices || [], true);
    await updateApiBaseHint(resPair.state?.apiBaseUrl);
    showStatus('Extension paired successfully!');
  });

  document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const authUrl = await validateAndAuthorizeApiBase();
    if (!authUrl) return;

    showStatus('Signing in...');
    const email = document.getElementById('email-input').value;
    const password = document.getElementById('password-input').value;
    const resLogin = await sendMsg('LOGIN_WITH_PASSWORD', {
      apiBaseUrl: authUrl.apiBaseToSave,
      email,
      password
    });
    if (!resLogin.ok) {
      showStatus(resLogin.error || 'Login failed.', true);
      return;
    }
    document.getElementById('password-input').value = '';
    renderState(resLogin.state, resLogin.notices || [], true);
    await updateApiBaseHint(resLogin.state?.apiBaseUrl);
    showStatus('Signed in & connected!');
  });

  document.getElementById('workspace-select').addEventListener('change', async (e) => {
    showStatus('Switching client...');
    const resSwitch = await sendMsg('SWITCH_WORKSPACE', { workspaceId: e.target.value });
    if (!resSwitch.ok) {
      showStatus(resSwitch.error || 'Switch failed.', true);
      return;
    }
    renderState(resSwitch.state, resSwitch.notices || []);
    showStatus('Client switched.');
  });

  document.getElementById('reload-notices-btn').addEventListener('click', async () => {
    const resList = await sendMsg('GET_STATE');
    if (resList.ok) {
      renderState(resList.state, resList.notices || []);
      showStatus('Notices refreshed.');
    }
  });

  document.getElementById('sync-gst-cookies-btn').addEventListener('click', async () => {
    const syncBtn = document.getElementById('sync-gst-cookies-btn');
    if (syncBtn) syncBtn.disabled = true;
    showStatus('Reading active gst.gov.in session cookies...');
    try {
      const resSync = await sendMsg('SYNC_GST_PORTAL_COOKIES');
      if (!resSync.ok) {
        showStatus(resSync.error || 'Could not sync GST Portal session cookies.', true);
        return;
      }
      renderState(resSync.state, null);
      showStatus(`Synced ${resSync.syncedCount} gst.gov.in cookies for Table 6.1 RPA!`);
    } finally {
      if (syncBtn) syncBtn.disabled = false;
    }
  });

  document.getElementById('logout-btn').addEventListener('click', async () => {
    const resOut = await sendMsg('LOGOUT');
    if (resOut.ok) {
      renderState(resOut.state, []);
      showStatus('Extension disconnected.');
    }
  });
}

init();

