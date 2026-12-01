/* global globalThis */
(function () {
  'use strict';

  const parser = globalThis.CandidTaxPortalParser;
  if (!parser || document.getElementById('candidtax-gst-assistant')) {
    return;
  }

  let extState = null;
  let extNotices = [];
  let scannedNotices = [];
  let isMinimized = true;
  let selectedNoticeId = '';
  let statusMessage = '';
  let statusTone = 'info';

  function sendMsg(type, payload = {}) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type, payload }, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(res || { ok: false, error: 'No response from background worker.' });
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

  function getActiveWorkspace() {
    if (!extState?.workspaces?.length) return null;
    return (
      extState.workspaces.find((w) => String(w.id) === String(extState.activeWorkspaceId)) ||
      extState.workspaces[0]
    );
  }

  function detectPortalGstin() {
    const headerScope =
      document.querySelector('header, .navbar, .user-info, #header') || document.body;
    return parser.extractGstinFromText(headerScope?.innerText || document.body?.innerText || '');
  }

  function scanPage() {
    scannedNotices = parser.scrapeNoticeRowsFromDocument(document);

    // Auto-select notice if its noticeNumber or ARN appears in current page text
    const bodyUpper = (document.body?.innerText || '').toUpperCase();
    if (extNotices.length > 0 && !selectedNoticeId) {
      const matched = extNotices.find(
        (n) =>
          (n.noticeNumber && bodyUpper.includes(String(n.noticeNumber).toUpperCase())) ||
          (n.arn && bodyUpper.includes(String(n.arn).toUpperCase()))
      );
      if (matched) {
        selectedNoticeId = matched._id;
      } else {
        const draftFirst = extNotices.find((n) => n.replyDraft) || extNotices[0];
        if (draftFirst) selectedNoticeId = draftFirst._id;
      }
    }
  }

  function setStatus(msg, tone = 'info') {
    statusMessage = msg;
    statusTone = tone;
    render();
  }

  async function refreshExtensionData() {
    const res = await sendMsg('GET_STATE');
    if (res.ok) {
      extState = res.state;
      extNotices = res.notices || [];
    }
    scanPage();
    render();
  }

  async function handleImportNotices() {
    scanPage();
    if (scannedNotices.length === 0) {
      setStatus('No notice table detected on this view. Open "View Notices and Orders".', 'warn');
      return;
    }
    setStatus(`Importing ${scannedNotices.length} notice(s)...`, 'info');
    const res = await sendMsg('SYNC_NOTICES', { notices: scannedNotices });
    if (!res.ok) {
      setStatus(res.error || 'Failed to import notices.', 'error');
      return;
    }
    const { created = 0, updated = 0, notices = [] } = res.result || {};
    extNotices = notices;
    setStatus(`Imported cleanly: ${created} added, ${updated} updated.`, 'success');
  }

  async function handleSwitchWorkspace(workspaceId) {
    setStatus('Switching active client...', 'info');
    const res = await sendMsg('SWITCH_WORKSPACE', { workspaceId });
    if (!res.ok) {
      setStatus(res.error || 'Could not switch client.', 'error');
      return;
    }
    extState = res.state;
    extNotices = res.notices || [];
    selectedNoticeId = extNotices[0]?._id || '';
    setStatus('Active client switched.', 'success');
  }

  function setNativeFieldValue(el, value, protoClass) {
    const desc = protoClass ? Object.getOwnPropertyDescriptor(protoClass.prototype, 'value') : null;
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  function handlePrefillUsername() {
    const ws = getActiveWorkspace();
    const uname = ws?.gstPortalUsername;
    if (!uname) {
      setStatus('No GST Portal Username saved for this client workspace yet.', 'warn');
      return;
    }
    const input = parser.findLoginUsernameInput(document);
    if (!input) {
      setStatus('Login username box not found on this page.', 'warn');
      return;
    }
    input.focus();
    setNativeFieldValue(input, uname, HTMLInputElement);
    setStatus(`Username "${uname}" filled. Enter Password & CAPTCHA to login.`, 'success');
  }

  function handleAutoFillReply() {
    const notice = extNotices.find((n) => n._id === selectedNoticeId);
    if (!notice) {
      setStatus('Select a notice record first.', 'warn');
      return;
    }
    if (!notice.replyDraft || !notice.replyDraft.trim()) {
      setStatus('No drafted reply found for this notice. Click "Auto-Draft Reply" in CandidTax first.', 'warn');
      return;
    }
    const targets = parser.findReplyTargetInputs(document);
    if (targets.length === 0) {
      setStatus('No reply textbox detected on this page. Open the Reply screen or use Copy Reply.', 'warn');
      return;
    }
    const target = targets[0];
    target.focus();
    setNativeFieldValue(target, notice.replyDraft, HTMLTextAreaElement);
    setStatus(`Filled reply draft for ${notice.noticeNumber}. Review, attach PDF & submit via EVC/DSC.`, 'success');
  }

  async function handleCopyDraft() {
    const notice = extNotices.find((n) => n._id === selectedNoticeId);
    if (!notice?.replyDraft) {
      setStatus('No reply draft saved on this notice.', 'warn');
      return;
    }
    try {
      await navigator.clipboard.writeText(notice.replyDraft);
      setStatus(`Copied reply draft for ${notice.noticeNumber}.`, 'success');
    } catch {
      setStatus('Clipboard access blocked. Copy from CandidTax web app instead.', 'warn');
    }
  }

  async function handleSaveArn() {
    const notice = extNotices.find((n) => n._id === selectedNoticeId);
    if (!notice) {
      setStatus('Select a notice first.', 'warn');
      return;
    }
    const arnInput = document.getElementById('ct-arn-input');
    const arnVal = String(arnInput?.value || '').trim();
    if (!arnVal) {
      setStatus('Enter or detect Reply ARN before saving.', 'warn');
      return;
    }
    setStatus('Saving Reply ARN...', 'info');
    const res = await sendMsg('SAVE_REPLY_ARN', {
      noticeId: notice._id,
      replyArn: arnVal,
      status: 'REPLIED',
      replyFormType: notice.replyFormType || 'ASMT-11'
    });
    if (!res.ok) {
      setStatus(res.error || 'Failed to save ARN.', 'error');
      return;
    }
    extNotices = res.notices || extNotices;
    setStatus(`Saved Reply ARN (${arnVal}) & marked REPLIED.`, 'success');
  }

  const root = document.createElement('div');
  root.id = 'candidtax-gst-assistant';
  document.body.appendChild(root);

  function render() {
    const activeWs = getActiveWorkspace();
    const isConnected = Boolean(extState?.token);
    const portalGstin = isConnected ? detectPortalGstin() : null;
    const mismatchWs =
      portalGstin && activeWs?.gstin && portalGstin !== activeWs.gstin
        ? extState.workspaces.find((w) => w.gstin === portalGstin) || { gstin: portalGstin, unmatched: true }
        : null;

    const detectedArn = parser.extractSubmittedArnFromPage(document) || '';
    const selectedNotice = extNotices.find((n) => n._id === selectedNoticeId) || null;
    const hasUsernameField = Boolean(parser.findLoginUsernameInput(document));

    if (isMinimized) {
      root.innerHTML = `
        <button id="ct-toggle-pill" class="ct-pill" type="button">
          <span class="ct-dot ${isConnected ? 'ct-dot-on' : 'ct-dot-off'}"></span>
          <span>CandidTax CA</span>
          ${scannedNotices.length > 0 ? `<span class="ct-badge">${scannedNotices.length} Notices</span>` : ''}
        </button>
      `;
      document.getElementById('ct-toggle-pill')?.addEventListener('click', () => {
        isMinimized = false;
        scanPage();
        render();
      });
      return;
    }

    root.innerHTML = `
      <div class="ct-card">
        <div class="ct-header">
          <div>
            <div class="ct-title">CandidTax Notice Assistant</div>
            <div class="ct-sub">
              ${
                isConnected && activeWs
                  ? `${escapeHtml(activeWs.name)} • ${escapeHtml(activeWs.gstin || 'No GSTIN')}`
                  : 'Open extension icon to connect CandidTax'
              }
            </div>
          </div>
          <div class="ct-header-actions">
            <button id="ct-refresh-btn" class="ct-icon-btn" type="button" title="Rescan & Refresh">&#8635;</button>
            <button id="ct-min-btn" class="ct-icon-btn" type="button" title="Minimize">&minus;</button>
          </div>
        </div>

        <div class="ct-body">
          ${
            !isConnected
              ? `
                <div class="ct-alert ct-warn">
                  Click the <strong>CandidTax</strong> icon in Chrome toolbar and click
                  <strong>Connect from Open Web App</strong> (or sign in) first.
                </div>
              `
              : `
                ${
                  mismatchWs
                    ? `
                      <div class="ct-alert ct-warn">
                        Portal GSTIN <strong>${escapeHtml(portalGstin)}</strong> does not match active client (${escapeHtml(activeWs?.gstin)}).
                        ${
                          !mismatchWs.unmatched
                            ? `<button id="ct-switch-detected" class="ct-inline-btn" type="button">Switch Client</button>`
                            : ''
                        }
                      </div>
                    `
                    : ''
                }

                ${
                  hasUsernameField
                    ? `
                      <div class="ct-section">
                        <div class="ct-section-title">Portal Login Helper</div>
                        <button id="ct-prefill-user" class="ct-btn ct-btn-outline" type="button">
                          Pre-fill GST Username
                        </button>
                        <div class="ct-hint">Password &amp; CAPTCHA stay under CA control.</div>
                      </div>
                    `
                    : ''
                }

                <div class="ct-section">
                  <div class="ct-section-title">
                    1. Import Notices (${scannedNotices.length} visible on page)
                  </div>
                  <button id="ct-import-btn" class="ct-btn ct-btn-primary" type="button">
                    Import Visible Notices
                  </button>
                </div>

                <div class="ct-section">
                  <div class="ct-section-title">2. Auto-Fill Draft Reply (${extNotices.length} saved)</div>
                  <select id="ct-notice-select" class="ct-select">
                    <option value="">-- Select Saved Notice --</option>
                    ${extNotices
                      .map(
                        (n) =>
                          `<option value="${escapeHtml(n._id)}" ${
                            n._id === selectedNoticeId ? 'selected' : ''
                          }>${escapeHtml(n.formType)} • ${escapeHtml(n.noticeNumber)}${
                            n.replyDraft ? ' (Draft Ready)' : ''
                          }</option>`
                      )
                      .join('')}
                  </select>
                  <div class="ct-btn-row">
                    <button id="ct-autofill-btn" class="ct-btn ct-btn-primary" type="button">
                      Auto-Fill Reply
                    </button>
                    <button id="ct-copy-btn" class="ct-btn ct-btn-outline" type="button">
                      Copy Draft
                    </button>
                  </div>
                  ${
                    selectedNotice?.replyDraft
                      ? `<div class="ct-draft-preview">${escapeHtml(selectedNotice.replyDraft.slice(0, 140))}${selectedNotice.replyDraft.length > 140 ? '...' : ''}</div>`
                      : ''
                  }
                </div>

                <div class="ct-section">
                  <div class="ct-section-title">3. Save Portal Reply ARN</div>
                  <div class="ct-btn-row">
                    <input
                      id="ct-arn-input"
                      class="ct-input"
                      type="text"
                      placeholder="Reply ARN (after EVC/DSC)"
                      value="${escapeHtml(detectedArn || selectedNotice?.replyArn || '')}"
                    />
                    <button id="ct-save-arn-btn" class="ct-btn ct-btn-success" type="button">
                      Save
                    </button>
                  </div>
                </div>
              `
          }

          ${
            statusMessage
              ? `<div class="ct-status ct-${statusTone}">${escapeHtml(statusMessage)}</div>`
              : ''
          }
        </div>
      </div>
    `;

    document.getElementById('ct-min-btn')?.addEventListener('click', () => {
      isMinimized = true;
      render();
    });
    document.getElementById('ct-refresh-btn')?.addEventListener('click', refreshExtensionData);
    document.getElementById('ct-switch-detected')?.addEventListener('click', () => {
      if (mismatchWs && !mismatchWs.unmatched) {
        handleSwitchWorkspace(mismatchWs.id);
      }
    });
    document.getElementById('ct-prefill-user')?.addEventListener('click', handlePrefillUsername);
    document.getElementById('ct-import-btn')?.addEventListener('click', handleImportNotices);
    document.getElementById('ct-notice-select')?.addEventListener('change', (e) => {
      selectedNoticeId = e.target.value;
      render();
    });
    document.getElementById('ct-autofill-btn')?.addEventListener('click', handleAutoFillReply);
    document.getElementById('ct-copy-btn')?.addEventListener('click', handleCopyDraft);
    document.getElementById('ct-save-arn-btn')?.addEventListener('click', handleSaveArn);
  }

  let lastUrl = location.href;
  let lastNoticeCount = -1;
  setInterval(() => {
    const currentUrl = location.href;
    const prevCount = lastNoticeCount;
    if (currentUrl !== lastUrl) {
      lastUrl = currentUrl;
      selectedNoticeId = '';
      scanPage();
      lastNoticeCount = scannedNotices.length;
      render();
      return;
    }
    const tablesCount = document.querySelectorAll('table tr').length;
    if (tablesCount > 0) {
      scanPage();
      lastNoticeCount = scannedNotices.length;
      if (lastNoticeCount !== prevCount) {
        render();
      }
    }
  }, 2000);

  refreshExtensionData();
})();
