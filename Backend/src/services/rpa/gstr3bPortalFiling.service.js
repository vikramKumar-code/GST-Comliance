'use strict';

/**
 * Interactive In-App GSTR-3B Portal Browser Filing Service (Genius-style Hybrid Flow)
 *
 * Uses the workspace's authenticated gst.gov.in session cookies (captured via
 * PortalLoginCaptchaModal or Chrome Extension) to drive the complete GSTR-3B
 * lifecycle directly on services.gst.gov.in without requiring an initial GSP API OTP:
 *   1. startFilingSession -> Open Return Dashboard -> GSTR-3B Prepare Online ->
 *      Save / Table 6.1 Offset (or Nil Yes) -> Proceed to File -> Extract Signatories
 *   2. requestEvcOtp     -> Select Authorised Signatory + Declaration -> Click File with EVC ->
 *      Trigger official EVC OTP to registered mobile/email
 *   3. verifyEvcAndFile  -> Enter human-submitted EVC OTP -> Verify -> Extract real ARN ->
 *      Persist Filing & AuditLog
 *
 * Security & Integrity invariants:
 * - Never fabricates an ARN or marks Filed without explicit GST portal confirmation.
 * - Never bypasses CAPTCHA; missing/expired portal cookies fail closed with
 *   details.portalAuthRequired = true so the UI triggers PortalLoginCaptchaModal.
 * - Every filingSessionId UUID is bound strictly to (workspaceId, ownerKey).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const logger = require('../../utils/logger');
const ApiError = require('../../utils/apiError');
const Workspace = require('../../models/Workspace');
const Filing = require('../../models/Filing');
const AuditLog = require('../../models/AuditLog');
const Gstr3bOffsetBot = require('./gstr3bOffsetBot');
const PortalBrowserPool = require('./portalBrowserPool');

const PORTAL_DASHBOARD_URL = 'https://services.gst.gov.in/services/auth/fowelcome';
const SESSION_TTL_MS = 4 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 15;

const MONTH_NAMES = {
  '01': 'January',
  '02': 'February',
  '03': 'March',
  '04': 'April',
  '05': 'May',
  '06': 'June',
  '07': 'July',
  '08': 'August',
  '09': 'September',
  '10': 'October',
  '11': 'November',
  '12': 'December'
};

const SELECTORS = {
  loginIndicator: 'input#username:visible, input#user_pass:visible, input[name="user_pass"]:visible',
  portalError: 'span.err:visible, .err-msg:visible, .alert-danger:visible, #errorMsg:visible, [ng-show*="err"]:visible',
  proceedToFileEnabled:
    'button:has-text("PROCEED TO FILE"):visible:not([disabled]):not(.disabled), button:has-text("Proceed to File"):visible:not([disabled]):not(.disabled), a:has-text("PROCEED TO FILE"):visible:not(.disabled), input[value*="PROCEED TO FILE" i]:visible:not([disabled])',
  saveGstr3b:
    'button:has-text("SAVE GSTR3B"):visible:not([disabled]), button:has-text("Save GSTR3B"):visible:not([disabled]), button:has-text("SAVE GSTR-3B"):visible:not([disabled]), button#saveGstr3b:visible:not([disabled])',
  refreshGstr3b:
    'button:has-text("REFRESH"):visible:not([disabled]), button[title*="Refresh" i]:visible:not([disabled]), a:has-text("REFRESH"):visible',
  proceedToPayment:
    'button:has-text("PROCEED TO PAYMENT"):visible:not([disabled]), button:has-text("Proceed to Payment"):visible:not([disabled]), a:has-text("PROCEED TO PAYMENT"):visible:not(.disabled), button#proceed_to_payment:visible:not([disabled]), [ng-click*="proceedToPayment"]:visible:not([disabled])',
  postCreditBtn:
    'button:has-text("MAKE PAYMENT/POST CREDIT TO LEDGER"):visible:not([disabled]), button:has-text("Make Payment/Post Credit to Ledger"):visible:not([disabled]), button:has-text("POST CREDIT TO LEDGER"):visible:not([disabled]), button:has-text("Post Credit to Ledger"):visible:not([disabled]), button#btn_make_payment:visible:not([disabled]), button#btnMakePayment:visible:not([disabled])',
  confirmYes: '.modal-dialog:visible button:has-text("YES"), .modal-dialog:visible button:has-text("Yes"), button#confirm_yes:visible, button.btn-confirm:visible',
  confirmOk: '.modal-dialog:visible button:has-text("OK"), .modal-dialog:visible button:has-text("Ok")',
  declarationCheckbox: 'input[type="checkbox"]:visible, input[type="checkbox"][ng-model*="dec" i]',
  signatorySelect: 'select#signatory:visible, select[name*="signatory" i]:visible, select[ng-model*="signatory" i]:visible, select:visible',
  fileWithEvcBtn:
    'button:has-text("FILE GSTR-3B WITH EVC"):visible, button:has-text("File GSTR-3B with EVC"):visible, button:has-text("FILE GSTR3B WITH EVC"):visible, button:has-text("FILE WITH EVC"):visible, button:has-text("File with EVC"):visible, a:has-text("FILE GSTR-3B WITH EVC"):visible, a:has-text("FILE WITH EVC"):visible',
  evcOtpInput: 'input#otp:visible, input[name*="otp" i]:visible, input[placeholder*="OTP" i]:visible, .modal-dialog:visible input[type="text"]:visible, .modal-dialog:visible input[type="password"]:visible',
  verifyOtpBtn: '.modal-dialog:visible button:has-text("VERIFY"), .modal-dialog:visible button:has-text("Verify"), button#verifyOtp:visible, button:has-text("VERIFY"):visible',
  resendOtpBtn: '.modal-dialog:visible a:has-text("Resend"), .modal-dialog:visible button:has-text("Resend")'
};

let playwrightModule = null;
try {
  playwrightModule = require('playwright');
} catch {
  playwrightModule = null;
}

const activeSessions = new Map();
let customLauncher = null;

function buildOwnerKey(workspaceId, userId, sessionId) {
  return `${String(workspaceId || '')}:${String(userId || sessionId || 'anon')}`;
}

function getEffectivePlaywright() {
  return customLauncher || playwrightModule;
}

async function closeSessionResources(entry) {
  if (!entry) return;
  if (entry.expiryTimer) {
    clearTimeout(entry.expiryTimer);
    entry.expiryTimer = null;
  }
  if (entry.context) {
    await entry.context.close().catch(() => {});
    entry.context = null;
  }
  if (entry.browser && entry.ownsBrowser !== false && !PortalBrowserPool.isSharedBrowser(entry.browser)) {
    await entry.browser.close().catch(() => {});
  }
  entry.browser = null;
  entry.page = null;
}

async function cleanupSession(filingSessionId) {
  const entry = activeSessions.get(filingSessionId);
  if (!entry) return;
  activeSessions.delete(filingSessionId);
  await closeSessionResources(entry);
}

function scheduleExpiry(entry) {
  if (entry.expiryTimer) {
    clearTimeout(entry.expiryTimer);
  }
  entry.expiresAt = Date.now() + SESSION_TTL_MS;
  entry.expiryTimer = setTimeout(() => {
    void cleanupSession(entry.filingSessionId);
  }, SESSION_TTL_MS);
  if (typeof entry.expiryTimer.unref === 'function') {
    entry.expiryTimer.unref();
  }
}

function assertOwnedSession(filingSessionId, workspaceId, ownerKey) {
  if (!filingSessionId || typeof filingSessionId !== 'string') {
    throw ApiError.validationError('filingSessionId is required.');
  }
  const entry = activeSessions.get(filingSessionId.trim());
  if (!entry) {
    throw ApiError.sessionExpired(
      'GSTR-3B portal filing session has expired or closed. Please start again.'
    );
  }
  if (String(entry.workspaceId) !== String(workspaceId) || entry.ownerKey !== ownerKey) {
    throw ApiError.forbidden('You are not authorized to access this filing session.');
  }
  if (Date.now() > entry.expiresAt) {
    void cleanupSession(entry.filingSessionId);
    throw ApiError.sessionExpired('GSTR-3B portal filing session expired. Please start again.');
  }
  return entry;
}

async function launchBrowser({ headless = null } = {}) {
  const pw = getEffectivePlaywright();
  if (!pw?.chromium) {
    throw ApiError.providerError(
      'Playwright browser engine is not available on this server.',
      503
    );
  }

  const resolvedHeadless =
    typeof headless === 'boolean'
      ? headless
      : customLauncher || PortalBrowserPool.isHeadlessServer()
      ? true
      : process.env.GST_PORTAL_HEADLESS === 'false'
      ? false
      : !PortalBrowserPool.isPreferVisible();

  const doLaunch = async () => {
    const launchOptions = {
      headless: resolvedHeadless,
      channel: 'chrome',
      ignoreDefaultArgs: ['--enable-automation'],
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled'
      ]
    };

    try {
      return await pw.chromium.launch(launchOptions);
    } catch (err) {
      logger.warn('System Chrome launch failed in Gstr3bPortalFilingService; falling back to chromium', {
        error: err.message
      });
      delete launchOptions.channel;
      return pw.chromium.launch(launchOptions);
    }
  };

  if (customLauncher) {
    return doLaunch();
  }
  return PortalBrowserPool.getSharedBrowser(doLaunch, { headless: resolvedHeadless });
}

function extractArnFromText(text) {
  const raw = String(text || '');
  const m = raw.match(/\bARN\s*(?:is|number|no\.?)?\s*[:#-]?\s*([A-Z]{2}[A-Z0-9]{11,16})\b/i);
  if (m?.[1]) return m[1].toUpperCase();
  const generic = raw.match(/\b([A-Z]{2}\d{13})\b/);
  return generic?.[1] || null;
}

function throwPortalAuthRequired(reason = 'CAPTCHA_REQUIRED', message = null) {
  const err = ApiError.validationError(
    message ||
      'GST Portal browser session expired or missing. Complete Portal Login (CAPTCHA) and retry filing.'
  );
  err.errorCd = reason;
  err.details = {
    portalAuthRequired: true,
    reason,
    zeroLiabilityItc: false
  };
  throw err;
}

async function readVisiblePortalError(page) {
  const loc = page.locator(SELECTORS.portalError).first();
  if (await loc.isVisible().catch(() => false)) {
    return (await loc.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
  }
  return '';
}

async function persistFreshCookies(workspaceId, context) {
  if (!workspaceId || !context) return;
  try {
    const raw = await context.cookies().catch(() => []);
    const normalized = Gstr3bOffsetBot.normalizeCookies(raw, '.gst.gov.in');
    if (normalized.length > 0) {
      await Workspace.findByIdAndUpdate(workspaceId, {
        $set: { 'gstPortalSession.cookies': normalized }
      }).catch(() => {});
    }
  } catch {
    // Non-critical
  }
}

async function dismissNoticeDialogs(page) {
  // Always dismiss foreground .modal-dialog popups (e.g. Aadhaar KYC "REMIND ME LATER") before background buttons
  const modalClose = page
    .locator(
      '.modal-dialog:visible a:has-text("REMIND ME LATER"), ' +
        '.modal-dialog:visible button:has-text("REMIND ME LATER"), ' +
        '.modal-dialog:visible a:has-text("Remind Me Later"), ' +
        '.modal-dialog:visible button:has-text("Remind Me Later"), ' +
        '.modal-dialog:visible a:has-text("NO THANKS"), ' +
        '.modal-dialog:visible button:has-text("NO THANKS"), ' +
        '.modal-dialog:visible a:has-text("CLOSE"), ' +
        '.modal-dialog:visible button:has-text("CLOSE"), ' +
        '.modal-dialog:visible a:has-text("Close"), ' +
        '.modal-dialog:visible button:has-text("Close"), ' +
        '.modal-dialog:visible button.close, ' +
        '.modal-dialog:visible a.close, ' +
        // GSTN's System Generated Summary overlay is not consistently wrapped
        // in Bootstrap's .modal-dialog node, so include its visible CLOSE action.
        '[role="dialog"]:visible button:has-text("CLOSE"), ' +
        '[role="dialog"]:visible a:has-text("CLOSE"), ' +
        '.modal:visible button:has-text("CLOSE"), ' +
        '.modal:visible a:has-text("CLOSE"), ' +
        'button:has-text("CLOSE"):visible'
    )
    .first();
  if (await modalClose.isVisible({ timeout: 250 }).catch(() => false)) {
    await modalClose
      .click({ timeout: 2500 })
      .catch(() => modalClose.evaluate((el) => el.click()).catch(() => {}));
    await page.waitForTimeout(350);
    return true;
  }

  // Only click "Continue to Dashboard" when no blocking modal dialog is open
  const hasBlockingModal = await page
    .locator('.modal-dialog:visible')
    .first()
    .isVisible({ timeout: 150 })
    .catch(() => false);
  if (!hasBlockingModal) {
    const contBtn = page
      .locator(
        'button:has-text("CONTINUE TO DASHBOARD"):visible, a:has-text("CONTINUE TO DASHBOARD"):visible, ' +
          'button:has-text("Continue to Dashboard"):visible, a:has-text("Continue to Dashboard"):visible'
      )
      .first();
    if (await contBtn.isVisible({ timeout: 200 }).catch(() => false)) {
      await contBtn.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(500);
      return true;
    }
  }
  return false;
}

async function isOnPortalLoginPage(page) {
  const url = String(page.url() || '').toLowerCase();
  if (
    url.includes('/login') ||
    url.includes('/error/accessdenied') ||
    url.includes('sessionexpired') ||
    (url.includes('www.gst.gov.in') && !url.includes('/services/'))
  ) {
    return true;
  }
  if (await page.locator(SELECTORS.loginIndicator).first().isVisible({ timeout: 200 }).catch(() => false)) {
    return true;
  }
  return page
    .locator(
      'h1:has-text("Access Denied"):visible, h2:has-text("Access Denied"):visible, ' +
        '.alert:has-text("session is expired"):visible, p:has-text("Your session is expired"):visible'
    )
    .first()
    .isVisible({ timeout: 150 })
    .catch(() => false);
}

async function selectOptionSmart(selectLocator, regexList = []) {
  try {
    return await selectLocator.evaluate(
      (el, rawPatterns) => {
        const opts = Array.from(el.options || []);
        for (const pat of rawPatterns) {
          const rx = new RegExp(pat.source, pat.flags);
          const idx = opts.findIndex((o) => {
            const label = (o.textContent || o.label || '').replace(/\s+/g, ' ').trim();
            const val = String(o.value || '').trim();
            return (label && rx.test(label)) || (val && rx.test(val));
          });
          if (idx >= 0) {
            if (el.selectedIndex !== idx) {
              el.selectedIndex = idx;
              el.value = opts[idx].value;
              el.dispatchEvent(new Event('change', { bubbles: true }));
              el.dispatchEvent(new Event('input', { bubbles: true }));
              return { changed: true, matched: (opts[idx].textContent || opts[idx].value || '').trim() };
            }
            return { changed: false, matched: (opts[idx].textContent || opts[idx].value || '').trim() };
          }
        }
        return { changed: false, matched: null };
      },
      regexList.map((r) => ({ source: r.source, flags: r.flags }))
    );
  } catch {
    return { changed: false, matched: null };
  }
}

async function markGstr3bPrepareDeep(page) {
  const botMarked = await Gstr3bOffsetBot._test.markGstr3bPrepareButton(page);
  if (botMarked) return true;

  return page
    .evaluate(() => {
      document.querySelectorAll('[data-rpa-gstr3b-prepare]').forEach((el) => {
        el.removeAttribute('data-rpa-gstr3b-prepare');
      });

      const candidates = Array.from(document.querySelectorAll('button, a, input[type="button"]')).filter((el) => {
        const txt = (el.innerText || el.textContent || el.value || '').replace(/\s+/g, ' ').trim();
        if (!/^prepare\s+online$/i.test(txt)) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && !el.disabled;
      });

      for (const btn of candidates) {
        let node = btn.parentElement;
        for (let depth = 0; depth < 10 && node && node !== document.body; depth += 1) {
          const cardText = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').toUpperCase();
          const has3b = /\bGSTR\s*-?\s*3B\b/.test(cardText);
          const hasOtherReturn = /\bGSTR\s*-?\s*1\b|\bGSTR\s*-?\s*2[AB]?\b/.test(cardText);
          if (has3b && !hasOtherReturn) {
            btn.setAttribute('data-rpa-gstr3b-prepare', '1');
            return true;
          }
          node = node.parentElement;
        }
      }
      return false;
    })
    .catch(() => false);
}

async function selectPeriodAndOpenGstr3b(page, context, period, isNil, timeoutMs = 45000) {
  const mNum = parseInt(period.slice(0, 2), 10);
  const yNum = parseInt(period.slice(2), 10);
  const fyStart = mNum >= 4 ? yNum : yNum - 1;
  const fyEndShort = String((fyStart + 1) % 100).padStart(2, '0');
  const fyStr = `${fyStart}-${fyEndShort}`;
  const fyFullStr = `${fyStart}-${fyStart + 1}`;
  const targetMonthName = MONTH_NAMES[period.slice(0, 2)] || 'October';
  const targetMonthNum = period.slice(0, 2);
  const qtrNum = mNum <= 3 ? 4 : mNum <= 6 ? 1 : mNum <= 9 ? 2 : 3;

  const startTime = Date.now();
  const deadline = startTime + timeoutMs;
  let didTriggerPostCredit = false;
  let didClickSave = false;
  let didAnswerNilQuestionnaire = false;
  let lastSearchAt = 0;
  let lastLoggedSec = -10;

  while (Date.now() < deadline) {
    const pages = context.pages().filter((pg) => !pg.isClosed());
    if (pages.length > 1) {
      page = pages[pages.length - 1];
      await page.bringToFront().catch(() => {});
      for (let i = 0; i < pages.length - 1; i += 1) {
        await pages[i].close().catch(() => {});
      }
    }

    if (await isOnPortalLoginPage(page)) {
      logger.warn('Gstr3bPortalFilingService redirected to login/accessdenied mid-navigation', {
        period,
        isNil,
        url: page.url()
      });
      try {
        const scratchDir = path.resolve(__dirname, '../../../scratch');
        fs.mkdirSync(scratchDir, { recursive: true });
        await page
          .screenshot({ path: path.join(scratchDir, 'gstr3b_portal_auth_trigger.png'), fullPage: true })
          .catch(() => {});
      } catch {
        // Non-critical diagnostic screenshot
      }
      throwPortalAuthRequired('CAPTCHA_REQUIRED');
    }

    const elapsedSec = Math.round((Date.now() - startTime) / 1000);
    if (elapsedSec - lastLoggedSec >= 5) {
      lastLoggedSec = elapsedSec;
      logger.info(`Gstr3bPortalFilingService navigation [${elapsedSec}s]`, {
        url: page.url(),
        isNil,
        period
      });
    }

    // Reached final filing page (Authorised Signatory + File with EVC visible)
    const evcBtnVisible = await page.locator(SELECTORS.fileWithEvcBtn).first().isVisible({ timeout: 300 }).catch(() => false);
    if (evcBtnVisible) {
      const decBox = page.locator(SELECTORS.declarationCheckbox).first();
      if (await decBox.isVisible({ timeout: 300 }).catch(() => false)) {
        const checked =
          typeof decBox.isChecked === 'function' ? await decBox.isChecked().catch(() => false) : false;
        if (!checked) {
          await decBox.check({ force: true }).catch(() => decBox.click({ force: true }).catch(() => {}));
          await page.waitForTimeout(300);
        }
      }
      const sigVisible = await page.locator(SELECTORS.signatorySelect).first().isVisible({ timeout: 400 }).catch(() => false);
      if (sigVisible) {
        return page;
      }
    }

    // Confirmation YES modal
    const yesBtn = page.locator(SELECTORS.confirmYes).first();
    if (await yesBtn.isVisible({ timeout: 300 }).catch(() => false)) {
      didTriggerPostCredit = true;
      await yesBtn.click().catch(() => {});
      await page.waitForTimeout(800);
      continue;
    }

    // Modal OK button (handles both Offset success confirmation and Cash shortfall errors)
    const modalDialog = page.locator('.modal-dialog:visible').first();
    const okBtn = modalDialog.locator('button:has-text("OK"), button:has-text("Ok")').first();
    if (await okBtn.isVisible({ timeout: 250 }).catch(() => false)) {
      const modalText = await modalDialog.innerText().catch(() => '');
      if (/insufficient|shortfall|deposit.*cash/i.test(modalText)) {
        const err = ApiError.validationError(
          `GST Portal Table 6.1 Error: ${modalText.replace(/\s+/g, ' ').trim()}`
        );
        err.errorCd = 'CASH_LEDGER_SHORTFALL';
        throw err;
      }
      await okBtn.click().catch(() => {});
      await page.waitForTimeout(700);
      if (didTriggerPostCredit && Gstr3bOffsetBot._test.isOffsetConfirmationText(modalText)) {
        await page.waitForTimeout(400);
      }
      continue;
    }

    // Dismiss advisory/notice modals before trying underlying controls
    if (await dismissNoticeDialogs(page)) {
      continue;
    }

    // PROCEED TO FILE button enabled -> click it to enter final Signatory/EVC screen
    const proceedFile = page.locator(SELECTORS.proceedToFileEnabled).first();
    if (
      (await proceedFile.isVisible({ timeout: 250 }).catch(() => false)) &&
      (await proceedFile.isEnabled().catch(() => true))
    ) {
      await proceedFile.scrollIntoViewIfNeeded().catch(() => {});
      await proceedFile.click().catch(() => {});
      await page.waitForTimeout(900);
      continue;
    }

    // GSTN Nil return questionnaire: supports both the 7-question questionnaire
    // (Yes on Q1 + No on Q2..Q7 for Nil, or No on Q1 for Regular) and single Yes/No prompts.
    if (!didAnswerNilQuestionnaire) {
      const nilQuestionnaire = page.locator('text=/Please answer the following questions/i').first();
      const hasMultiQ = await nilQuestionnaire.isVisible({ timeout: 150 }).catch(() => false);
      if (hasMultiQ) {
        const radios = page.locator('input[type="radio"]');
        const radioCount = await radios.count().catch(() => 0);
        logger.info('Gstr3bPortalFilingService found nil questionnaire', { period, isNil, radioCount });
        if (radioCount >= 14) {
          if (isNil) {
            for (let questionIndex = 0; questionIndex < 7; questionIndex += 1) {
              const answerIndex = questionIndex === 0 ? 0 : 1; // Yes only for "Nil return?"
              const radio = radios.nth(questionIndex * 2 + answerIndex);
              await radio
                .check({ force: true, timeout: 1200 })
                .catch(() => radio.click({ force: true, timeout: 1200 }).catch(() => {}));
            }
          } else {
            const noRadio = radios.nth(1);
            await noRadio
              .check({ force: true, timeout: 1200 })
              .catch(() => noRadio.click({ force: true, timeout: 1200 }).catch(() => {}));
          }
          didAnswerNilQuestionnaire = true;
          const nextBtn = page
            .locator('button:has-text("NEXT"):visible:not([disabled]), button:has-text("Next"):visible:not([disabled])')
            .first();
          if (await nextBtn.isVisible({ timeout: 400 }).catch(() => false)) {
            await nextBtn.click({ timeout: 1500 }).catch(() => {});
            await page.waitForTimeout(900);
            continue;
          }
        }
      }

      const nilRadioSelector = isNil
        ? 'input[type="radio"][value="Y"]:visible, input[type="radio"]#yes:visible, label:has-text("Yes") input[type="radio"], label:has-text("Yes"):visible'
        : 'input[type="radio"][value="N"]:visible, input[type="radio"]#no:visible, label:has-text("No") input[type="radio"], label:has-text("No"):visible';
      const nilRadio = page.locator(nilRadioSelector).first();
      if (await nilRadio.isVisible({ timeout: 200 }).catch(() => false)) {
        await nilRadio.check({ force: true }).catch(() => nilRadio.click({ force: true }).catch(() => {}));
        await page.waitForTimeout(200);
        const nextBtn = page
          .locator('button:has-text("NEXT"):visible:not([disabled]), button:has-text("Next"):visible:not([disabled])')
          .first();
        if (await nextBtn.isVisible({ timeout: 500 }).catch(() => false)) {
          didAnswerNilQuestionnaire = true;
          await nextBtn.click({ timeout: 1500 }).catch(() => {});
          await page.waitForTimeout(900);
          continue;
        }
      }
    }

    // Table 6.1 MAKE PAYMENT / POST CREDIT TO LEDGER & GSTR-3B tiles flow
    if (!isNil) {
      const postCredit = page.locator(SELECTORS.postCreditBtn).first();
      if (await postCredit.isVisible({ timeout: 250 }).catch(() => false)) {
        const portalErr = await readVisiblePortalError(page);
        if (/insufficient|shortfall|additional cash/i.test(portalErr)) {
          const err = ApiError.validationError(`GST Portal Cash Shortfall: ${portalErr}`);
          err.errorCd = 'CASH_LEDGER_SHORTFALL';
          throw err;
        }
        didTriggerPostCredit = true;
        await postCredit.scrollIntoViewIfNeeded().catch(() => {});
        await postCredit.click().catch(() => {});
        await page.waitForTimeout(900);
        continue;
      }

      // SAVE GSTR3B before PROCEED TO PAYMENT if available & not yet clicked
      const saveBtn = page.locator(SELECTORS.saveGstr3b).first();
      if (!didClickSave && (await saveBtn.isVisible({ timeout: 200 }).catch(() => false))) {
        didClickSave = true;
        await saveBtn.scrollIntoViewIfNeeded().catch(() => {});
        await saveBtn.click().catch(() => {});
        await page.waitForTimeout(1200);
        continue;
      }

      // PROCEED TO PAYMENT
      const proceedPayment = page.locator(SELECTORS.proceedToPayment).first();
      if (await proceedPayment.isVisible({ timeout: 250 }).catch(() => false)) {
        await proceedPayment.scrollIntoViewIfNeeded().catch(() => {});
        await proceedPayment.click().catch(() => {});
        await page.waitForTimeout(900);
        continue;
      }

      // Refresh GSTR-3B status after save if Proceed to Payment hasn't unlocked yet
      if (didClickSave) {
        const refreshBtn = page.locator(SELECTORS.refreshGstr3b).first();
        if (await refreshBtn.isVisible({ timeout: 200 }).catch(() => false)) {
          await refreshBtn.click().catch(() => {});
          await page.waitForTimeout(900);
          continue;
        }
      }

      // Fallback: 6.1 Payment of tax tile click
      const table6Tile = page.locator('text="6.1 Payment of tax"').first();
      if (await table6Tile.isVisible({ timeout: 200 }).catch(() => false)) {
        await table6Tile.click().catch(() => {});
        await page.waitForTimeout(900);
        continue;
      }
    }

    // Return Dashboard: GSTR-3B PREPARE ONLINE button
    const foundPrepare = await markGstr3bPrepareDeep(page);
    if (foundPrepare) {
      await page.locator('[data-rpa-gstr3b-prepare="1"]').first().click().catch(() => {});
      await page.waitForTimeout(1000);
      continue;
    }

    // Check if GSTR-3B card is already Filed on Return Dashboard
    const cardAlreadyFiled = await page
      .evaluate(() => {
        const cards = Array.from(document.querySelectorAll('.panel, .card, div'));
        for (const c of cards) {
          const txt = (c.innerText || '').replace(/\s+/g, ' ').toUpperCase();
          if (txt.includes('GSTR-3B') && !txt.includes('GSTR-1') && /\bSTATUS\s*:\s*FILED\b/.test(txt)) {
            return true;
          }
        }
        return false;
      })
      .catch(() => false);
    if (cardAlreadyFiled) {
      throw ApiError.conflict(`GSTR-3B for period ${period} is already filed on the GST portal.`);
    }

    // Return Dashboard: Select FY / Quarter / Month + SEARCH (with cooldown so cards have time to render)
    const searchBtn = page
      .locator('button#search:visible, button:has-text("SEARCH"):visible, button:has-text("Search"):visible, input[value="SEARCH"]:visible')
      .first();
    if ((await searchBtn.isVisible({ timeout: 250 }).catch(() => false)) && Date.now() - lastSearchAt > 4500) {
      const fySelect = page
        .locator('select#fin_year:visible, select[name="fin_year"]:visible, select[name="fin"]:visible, select[ng-model*="fin" i]:visible')
        .first();
      if (await fySelect.isVisible({ timeout: 250 }).catch(() => false)) {
        const fySmart = await selectOptionSmart(fySelect, [
          new RegExp(`^${fyStart}\\s*-\\s*(?:${fyEndShort}|${fyStart + 1})$`, 'i'),
          new RegExp(`${fyStart}\\s*-\\s*(?:${fyEndShort}|${fyStart + 1})`, 'i')
        ]);
        if (!fySmart.matched) {
          await fySelect.selectOption({ label: fyStr }).catch(() => {});
          await fySelect.selectOption({ label: fyFullStr }).catch(() => {});
          await fySelect.selectOption({ value: fyStr }).catch(() => {});
        }
        if (fySmart.changed) await page.waitForTimeout(450);
      }

      const qtrSelect = page
        .locator('select#quarter:visible, select[name="quarter"]:visible, select[ng-model*="quarter" i]:visible')
        .first();
      if (await qtrSelect.isVisible({ timeout: 250 }).catch(() => false)) {
        const qtrSmart = await selectOptionSmart(qtrSelect, [
          new RegExp(`^quarter\\s*${qtrNum}\\b`, 'i'),
          new RegExp(`quarter\\s*${qtrNum}\\b`, 'i'),
          new RegExp(`^${qtrNum}$`)
        ]);
        if (!qtrSmart.matched) {
          await qtrSelect.selectOption({ label: `Quarter ${qtrNum}` }).catch(() => {});
          await qtrSelect.selectOption({ value: String(qtrNum) }).catch(() => {});
        }
        if (qtrSmart.changed) await page.waitForTimeout(450);
      }

      const monSelect = page
        .locator(
          'select#mon:visible, select#ret_period:visible, select[name="mon"]:visible, ' +
            'select[name="ret_period"]:visible, select[ng-model*="period" i]:visible, select[ng-model*="mon" i]:visible'
        )
        .first();
      if (await monSelect.isVisible({ timeout: 250 }).catch(() => false)) {
        const monSmart = await selectOptionSmart(monSelect, [
          new RegExp(`^${targetMonthName}$`, 'i'),
          new RegExp(`\\b${targetMonthName}\\b`, 'i'),
          new RegExp(`^${targetMonthNum}$`),
          new RegExp(`^${period}$`)
        ]);
        if (!monSmart.matched) {
          await monSelect.selectOption({ label: targetMonthName }).catch(() => {});
          await monSelect.selectOption({ value: targetMonthNum }).catch(() => {});
          await monSelect.selectOption({ value: period }).catch(() => {});
        }
        if (monSmart.changed) await page.waitForTimeout(250);
      }

      lastSearchAt = Date.now();
      await searchBtn.click({ timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(1000);
      continue;
    }

    // Authenticated dashboard -> Return Dashboard link/button
    const fileReturnsBtn = page
      .locator(
        'button:has-text("FILE RETURNS"):visible, a:has-text("FILE RETURNS"):visible, ' +
          'button:has-text("File Returns"):visible, a:has-text("File Returns"):visible, ' +
          'button:has-text("RETURN DASHBOARD"):visible, a:has-text("RETURN DASHBOARD"):visible, ' +
          'button:has-text("Return Dashboard"):visible, a:has-text("Return Dashboard"):visible, ' +
          'button:has-text("RETURNS DASHBOARD"):visible, a:has-text("RETURNS DASHBOARD"):visible, ' +
          'a[href*="returns/auth/dashboard"]:visible'
      )
      .first();
    if (await fileReturnsBtn.isVisible({ timeout: 250 }).catch(() => false)) {
      await fileReturnsBtn.evaluate((el) => el.removeAttribute('target')).catch(() => {});
      await fileReturnsBtn.click({ timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(1000);
      continue;
    }

    // Navbar Services -> Returns -> Returns Dashboard fallback
    const servicesMenu = page
      .locator('nav a:has-text("Services"):visible, .navbar a:has-text("Services"):visible, a.dropdown-toggle:has-text("Services"):visible')
      .first();
    if (await servicesMenu.isVisible({ timeout: 250 }).catch(() => false)) {
      await servicesMenu.click().catch(() => {});
      await page.waitForTimeout(250);
      const returnsSub = page.locator('a:has-text("Returns"):visible').first();
      if (await returnsSub.isVisible({ timeout: 250 }).catch(() => false)) {
        await returnsSub.click().catch(() => {});
        await page.waitForTimeout(250);
      }
      const returnsDash = page.locator('a:has-text("Returns Dashboard"):visible, a:has-text("Return Dashboard"):visible').first();
      if (await returnsDash.isVisible({ timeout: 250 }).catch(() => false)) {
        await returnsDash.evaluate((el) => el.removeAttribute('target')).catch(() => {});
        await returnsDash.click().catch(() => {});
        await page.waitForTimeout(1000);
        continue;
      }
    }

    await page.waitForTimeout(350);
  }

  // Diagnostic capture before failing
  const stuckUrl = page.url();
  let visibleButtons = [];
  try {
    visibleButtons = await page
      .evaluate(() =>
        Array.from(document.querySelectorAll('button, a.btn, input[type="button"], select'))
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })
          .slice(0, 15)
          .map((el) => `${el.tagName}:${(el.innerText || el.value || el.id || el.name || '').replace(/\s+/g, ' ').trim()}`)
      )
      .catch(() => []);
    const scratchDir = path.resolve(__dirname, '../../../scratch');
    fs.mkdirSync(scratchDir, { recursive: true });
    await page
      .screenshot({ path: path.join(scratchDir, 'gstr3b_portal_filing_timeout.png'), fullPage: true })
      .catch(() => {});
  } catch {
    // Non-critical diagnostic capture
  }

  logger.warn('Gstr3bPortalFilingService timed out navigating GST portal GSTR-3B File screen', {
    period,
    isNil,
    stuckUrl,
    visibleButtons
  });

  throw ApiError.providerError(
    `Timed out while navigating to GST Portal GSTR-3B File screen (Last screen: ${stuckUrl}). Please verify portal status and retry.`,
    504
  );
}

async function extractSignatories(page) {
  const sigSelect = page.locator(SELECTORS.signatorySelect).first();
  await sigSelect.waitFor({ state: 'visible', timeout: 10000 });

  const options = await sigSelect.evaluate((el) =>
    Array.from(el.options || []).map((opt) => ({
      value: String(opt.value || '').trim(),
      label: String(opt.textContent || opt.label || '').replace(/\s+/g, ' ').trim()
    }))
  );

  return options.filter(
    (opt) => opt.value && !/^select/i.test(opt.label) && !/^--/.test(opt.label)
  );
}

class Gstr3bPortalFilingService {
  static async startFilingSession({
    workspaceId,
    userId = null,
    sessionId = null,
    gstin,
    period,
    isNil = false
  }) {
    if (!workspaceId) throw ApiError.validationError('Workspace ID is required.');
    if (!gstin) throw ApiError.validationError('GSTIN is required.');
    if (!period) throw ApiError.validationError('Period (MMYYYY) is required.');

    const existing = await Filing.findOne({ workspaceId, type: 'GSTR3B', period }).lean();
    if (existing?.status === 'Filed' && existing.arn) {
      throw ApiError.conflict(
        `GSTR-3B for period ${period} is already filed with ARN: ${existing.arn}.`
      );
    }

    const ws = await Workspace.findById(workspaceId);
    if (!ws) {
      throw ApiError.notFound('Workspace not found.');
    }

    const normCookies = Gstr3bOffsetBot.normalizeCookies(ws.gstPortalSession?.cookies || [], '.gst.gov.in');
    if (normCookies.length === 0) {
      logger.warn('Gstr3bPortalFilingService missing portal cookies in workspace', {
        workspaceId: String(workspaceId),
        rawCookieCount: Array.isArray(ws.gstPortalSession?.cookies) ? ws.gstPortalSession.cookies.length : 0
      });
      throwPortalAuthRequired('PORTAL_CREDENTIALS_MISSING');
    }

    // Compute local summary in parallel with browser setup so Genius-like speed isn't delayed
    const localSummaryPromise = !isNil
      ? (async () => {
          try {
            const Gstr3bService = require('../gstr3b.service');
            const prepared = await Gstr3bService.preparePayload(workspaceId, gstin, period);
            return prepared?.summary || null;
          } catch {
            return null;
          }
        })()
      : Promise.resolve(null);

    if (activeSessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldestKey = activeSessions.keys().next().value;
      if (oldestKey) await cleanupSession(oldestKey);
    }

    const ownerKey = buildOwnerKey(workspaceId, userId, sessionId);
    let browser = null;
    let context = null;
    let page = null;
    let reusedWarmSession = false;

    try {
      if (!customLauncher) {
        const warm = await PortalBrowserPool.acquireWarmSession({ workspaceId, ownerKey });
        if (warm) {
          if (await isOnPortalLoginPage(warm.page)) {
            await warm.context.close().catch(() => {});
            if (warm.ownsBrowser !== false && !PortalBrowserPool.isSharedBrowser(warm.browser)) {
              await warm.browser.close().catch(() => {});
            }
          } else {
            browser = warm.browser;
            context = warm.context;
            page = warm.page;
            reusedWarmSession = true;
            logger.info('Gstr3bPortalFilingService reusing warm authenticated GST portal browser', {
              workspaceId: String(workspaceId),
              url: page.url()
            });
          }
        }
      }

      if (!browser) {
        browser = await launchBrowser();
        context = await browser.newContext({
          viewport: { width: 1366, height: 768 }
        });
        if (!customLauncher) {
          await PortalBrowserPool.applyAntiDetect(context);
        }

        let restoredCount = 0;
        for (const cookie of normCookies) {
          try {
            await context.addCookies([cookie]);
            restoredCount += 1;
          } catch {
            // Ignore malformed individual cookie
          }
        }
        if (restoredCount === 0) {
          throwPortalAuthRequired('PORTAL_CREDENTIALS_MISSING');
        }

        // Restore encrypted localStorage/sessionStorage snapshot so SPA auth survives restarts
        if (ws.gstPortalSession?.storageEnc && typeof context.addInitScript === 'function') {
          try {
            const { decrypt } = require('../../utils/crypto');
            const parsedStorage = JSON.parse(decrypt(ws.gstPortalSession.storageEnc));
            if (parsedStorage && typeof parsedStorage === 'object') {
              await context
                .addInitScript((snap) => {
                  try {
                    if (!window.location?.hostname?.endsWith('gst.gov.in')) return;
                    if (snap.localStorage) {
                      Object.entries(snap.localStorage).forEach(([k, v]) => {
                        if (window.localStorage.getItem(k) === null) window.localStorage.setItem(k, v);
                      });
                    }
                    if (snap.sessionStorage) {
                      Object.entries(snap.sessionStorage).forEach(([k, v]) => {
                        if (window.sessionStorage.getItem(k) === null) window.sessionStorage.setItem(k, v);
                      });
                    }
                  } catch {
                    // Ignore storage injection issues
                  }
                }, parsedStorage)
                .catch(() => {});
            }
          } catch {
            // Ignore malformed storage snapshot
          }
        }

        page = await context.newPage();
        page.setDefaultTimeout(25000);

        await page.goto(PORTAL_DASHBOARD_URL, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
        await page.waitForTimeout(800);
      } else {
        page.setDefaultTimeout(25000);
        const curUrl = String(page.url() || '');
        if (!curUrl.includes('/auth/')) {
          await page.goto(PORTAL_DASHBOARD_URL, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
          await page.waitForTimeout(500);
        }
      }

      if (await isOnPortalLoginPage(page)) {
        logger.warn('Gstr3bPortalFilingService session rejected at entry; requesting CAPTCHA login', {
          workspaceId: String(workspaceId),
          reusedWarmSession,
          url: page.url()
        });
        await PortalBrowserPool.invalidateWorkspace(workspaceId);
        throwPortalAuthRequired(
          'CAPTCHA_REQUIRED',
          'GST Portal session expired (Access Denied). Please complete Portal Login (CAPTCHA) and filing will resume automatically.'
        );
      }

      page = await selectPeriodAndOpenGstr3b(page, context, period, Boolean(isNil), 45000);
      const localSummary = await localSummaryPromise;

      // Tick Declaration checkbox & read Authorised Signatories
      const checkbox = page.locator(SELECTORS.declarationCheckbox).first();
      if (await checkbox.isVisible({ timeout: 3000 }).catch(() => false)) {
        await checkbox.check().catch(() => {});
      }

      const signatories = await extractSignatories(page);
      if (!signatories.length) {
        throw ApiError.providerError(
          'GST Portal File page loaded, but no Authorised Signatory was found.',
          502
        );
      }

      await persistFreshCookies(workspaceId, context);

      const ownsBrowser = Boolean(customLauncher) || !PortalBrowserPool.isSharedBrowser(browser);
      const filingSessionId = crypto.randomUUID();
      const entry = {
        filingSessionId,
        workspaceId: String(workspaceId),
        ownerKey,
        gstin: String(gstin).trim().toUpperCase(),
        period: String(period).trim(),
        isNil: Boolean(isNil),
        reusedWarmSession,
        ownsBrowser,
        localSummary,
        signatories,
        stage: 'READY_TO_FILE',
        browser,
        context,
        page,
        expiresAt: Date.now() + SESSION_TTL_MS,
        expiryTimer: null,
        busy: false
      };

      scheduleExpiry(entry);
      activeSessions.set(filingSessionId, entry);

      logger.info('Gstr3bPortalFilingService reached GST portal File screen with signatories', {
        workspaceId: entry.workspaceId,
        period: entry.period,
        isNil: entry.isNil,
        signatoryCount: signatories.length
      });

      return {
        filingSessionId,
        stage: 'READY_TO_FILE',
        gstin: entry.gstin,
        period: entry.period,
        isNil: entry.isNil,
        signatories,
        localSummary,
        expiresAt: new Date(entry.expiresAt).toISOString()
      };
    } catch (err) {
      const isAuthErr = Boolean(err?.details?.portalAuthRequired);
      if (
        !customLauncher &&
        !isAuthErr &&
        browser &&
        context &&
        page &&
        !(await isOnPortalLoginPage(page).catch(() => true))
      ) {
        await PortalBrowserPool.storeWarmSession({
          workspaceId: String(workspaceId),
          ownerKey,
          gstin: String(gstin).trim().toUpperCase(),
          browser,
          context,
          page
        }).catch(async () => {
          await context.close().catch(() => {});
        });
      } else {
        if (context) await context.close().catch(() => {});
        if (browser && (Boolean(customLauncher) || !PortalBrowserPool.isSharedBrowser(browser))) {
          await browser.close().catch(() => {});
        }
      }
      if (err instanceof ApiError) throw err;
      logger.error('Gstr3bPortalFilingService startFilingSession failed', {
        workspaceId: String(workspaceId),
        period,
        error: err.message
      });
      throw ApiError.providerError(
        `Could not prepare GSTR-3B on GST Portal: ${err.message}`,
        502
      );
    }
  }

  static async requestEvcOtp({
    filingSessionId,
    workspaceId,
    userId = null,
    sessionId = null,
    signatoryValue = '',
    declarationAccepted = true
  }) {
    if (!declarationAccepted) {
      throw ApiError.validationError('Statutory declaration must be accepted before requesting EVC OTP.');
    }

    const ownerKey = buildOwnerKey(workspaceId, userId, sessionId);
    const entry = assertOwnedSession(filingSessionId, workspaceId, ownerKey);
    if (entry.busy) {
      throw ApiError.validationError('A portal filing step is already in progress.');
    }

    const selectedSig =
      (signatoryValue && entry.signatories.find((s) => s.value === signatoryValue)) ||
      entry.signatories[0];

    if (!selectedSig) {
      throw ApiError.validationError('Please select a valid Authorised Signatory.');
    }

    entry.busy = true;
    try {
      const { page } = entry;
      if (await isOnPortalLoginPage(page)) {
        await cleanupSession(entry.filingSessionId);
        throwPortalAuthRequired('CAPTCHA_REQUIRED');
      }

      const checkbox = page.locator(SELECTORS.declarationCheckbox).first();
      if (await checkbox.isVisible({ timeout: 3000 }).catch(() => false)) {
        await checkbox.check().catch(() => {});
      }

      const sigSelect = page.locator(SELECTORS.signatorySelect).first();
      await sigSelect.waitFor({ state: 'visible', timeout: 8000 });
      await sigSelect.selectOption({ value: selectedSig.value });
      await page.waitForTimeout(400);

      const fileEvcBtn = page.locator(SELECTORS.fileWithEvcBtn).first();
      await fileEvcBtn.waitFor({ state: 'visible', timeout: 8000 });
      await fileEvcBtn.click();

      const otpLocator = page.locator(SELECTORS.evcOtpInput).first();
      const otpVisible = await otpLocator.waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false);

      if (!otpVisible) {
        const portalErr = await readVisiblePortalError(page);
        throw ApiError.validationError(
          portalErr || 'GST Portal did not open the EVC OTP prompt. Please verify signatory mobile/email on portal.'
        );
      }

      entry.stage = 'OTP_SENT';
      entry.selectedSignatory = selectedSig;
      scheduleExpiry(entry);

      return {
        filingSessionId: entry.filingSessionId,
        stage: 'OTP_SENT',
        selectedSignatory: selectedSig,
        message: `EVC OTP sent by GST Portal for signatory "${selectedSig.label}".`,
        expiresAt: new Date(entry.expiresAt).toISOString()
      };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw ApiError.providerError(`Failed to request portal EVC OTP: ${err.message}`, 502);
    } finally {
      entry.busy = false;
    }
  }

  static async verifyEvcAndFile({
    filingSessionId,
    workspaceId,
    userId = null,
    sessionId = null,
    otp = ''
  }) {
    const ownerKey = buildOwnerKey(workspaceId, userId, sessionId);
    const entry = assertOwnedSession(filingSessionId, workspaceId, ownerKey);

    const cleanOtp = String(otp || '').trim();
    if (!/^[A-Za-z0-9]{4,8}$/.test(cleanOtp)) {
      throw ApiError.validationError('Enter a valid 4 to 8 character EVC OTP.');
    }
    if (entry.busy) {
      throw ApiError.validationError('EVC verification is already in progress.');
    }

    entry.busy = true;
    try {
      const { page, context } = entry;
      const otpInput = page.locator(SELECTORS.evcOtpInput).first();
      await otpInput.waitFor({ state: 'visible', timeout: 8000 });
      await otpInput.fill(cleanOtp);

      const verifyBtn = page.locator(SELECTORS.verifyOtpBtn).first();
      await verifyBtn.waitFor({ state: 'visible', timeout: 8000 });
      await verifyBtn.click();

      const deadline = Date.now() + 25000;
      let confirmedArn = null;
      let portalErrorMsg = '';
      let confirmationText = '';

      while (Date.now() < deadline) {
        await page.waitForTimeout(350);
        const bodyText = await page.locator('body').innerText().catch(() => '');
        const foundArn = extractArnFromText(bodyText);
        if (foundArn && /success|filed|acknowledg/i.test(bodyText)) {
          confirmedArn = foundArn;
          confirmationText = bodyText.replace(/\s+/g, ' ').trim().slice(0, 400);
          break;
        }
        const errTxt = await readVisiblePortalError(page);
        if (errTxt && /invalid|incorrect|expired|otp|mismatch|failed/i.test(errTxt)) {
          portalErrorMsg = errTxt;
          break;
        }
      }

      if (portalErrorMsg) {
        scheduleExpiry(entry);
        const err = ApiError.validationError(portalErrorMsg);
        err.errorCd = 'INVALID_OTP';
        throw err;
      }

      if (!confirmedArn) {
        throw ApiError.providerError(
          'GST Portal did not return a confirmed ARN after EVC submission. Please check GST Portal Filing History before retrying.',
          504
        );
      }

      await persistFreshCookies(entry.workspaceId, context);

      const filedAt = new Date();
      const dd = String(filedAt.getDate()).padStart(2, '0');
      const mm = String(filedAt.getMonth() + 1).padStart(2, '0');
      const yyyy = filedAt.getFullYear();
      const dateStr = `${dd}/${mm}/${yyyy}`;
      let localRecordSaved = true;
      try {
        await Filing.findOneAndUpdate(
          { workspaceId: entry.workspaceId, type: 'GSTR3B', period: entry.period },
          {
            $set: {
              workspaceId: entry.workspaceId,
              gstin: entry.gstin,
              type: 'GSTR3B',
              period: entry.period,
              status: 'Filed',
              arn: confirmedArn,
              isNil: entry.isNil,
              mode: entry.isNil ? 'NIL_EVC' : 'EVC',
              declarationAccepted: true,
              filingDate: filedAt,
              dateStr,
              filedBy: userId || null,
              provider: 'GST_PORTAL_RPA',
              ...(entry.localSummary
                ? {
                    summary: {
                      taxable: Number(entry.localSummary.outwardTaxable || 0),
                      totalTax: Number(entry.localSummary.totalTax || 0),
                      rcmTax: Number(entry.localSummary.rcmLiability || 0),
                      eligibleItc: Number(entry.localSummary.eligibleItc || 0),
                      netCashPayable: Number(entry.localSummary.netCashPayable || 0)
                    }
                  }
                : {})
            }
          },
          { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
        );
      } catch (dbErr) {
        localRecordSaved = false;
        logger.error('Failed to persist Filing record after Portal RPA EVC filing', {
          arn: confirmedArn,
          error: dbErr.message
        });
      }

      await AuditLog.create({
        workspaceId: entry.workspaceId,
        userId: userId || null,
        gstin: entry.gstin,
        action: entry.isNil ? 'GSTR3B_NIL_FILE' : 'GSTR3B_FILE_EVC',
        status: 'SUCCESS',
        metadata: {
          period: entry.period,
          arn: confirmedArn,
          provider: 'GST_PORTAL_RPA',
          signatory: entry.selectedSignatory?.label || null
        }
      }).catch(() => {});

      try {
        const ReturnService = require('../return.service');
        ReturnService.invalidateSummaryCache(entry.gstin, entry.period);
      } catch {}

      const result = {
        success: true,
        type: 'GSTR3B',
        gstin: entry.gstin,
        period: entry.period,
        isNil: entry.isNil,
        arn: confirmedArn,
        filingDate: filedAt.toLocaleDateString('en-IN'),
        filedAtIso: filedAt.toISOString(),
        signatory: entry.selectedSignatory?.label || null,
        summary: entry.localSummary || null,
        confirmationText,
        mode: 'PORTAL_EVC_RPA',
        localRecordSaved,
        message: `GSTR-3B filed directly on GST Portal! Official ARN: ${confirmedArn}`
      };

      if (!customLauncher && entry.browser && entry.context && entry.page) {
        activeSessions.delete(entry.filingSessionId);
        if (entry.expiryTimer) {
          clearTimeout(entry.expiryTimer);
          entry.expiryTimer = null;
        }
        await entry.page.goto(PORTAL_DASHBOARD_URL, { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
        const pooled = await PortalBrowserPool.storeWarmSession({
          workspaceId: entry.workspaceId,
          ownerKey: entry.ownerKey,
          gstin: entry.gstin,
          browser: entry.browser,
          context: entry.context,
          page: entry.page
        }).catch(() => false);
        if (pooled) {
          entry.browser = null;
          entry.context = null;
          entry.page = null;
        } else {
          await closeSessionResources(entry);
        }
      } else {
        await cleanupSession(entry.filingSessionId);
      }
      return result;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw ApiError.providerError(`GST Portal EVC verification failed: ${err.message}`, 502);
    } finally {
      entry.busy = false;
    }
  }

  static async cancelFilingSession({ filingSessionId, workspaceId, userId = null, sessionId = null }) {
    if (!filingSessionId) return { closed: false };
    const entry = activeSessions.get(String(filingSessionId).trim());
    if (!entry) return { closed: false };

    const ownerKey = buildOwnerKey(workspaceId, userId, sessionId);
    if (String(entry.workspaceId) !== String(workspaceId) || entry.ownerKey !== ownerKey) {
      throw ApiError.forbidden('You are not authorized to close this filing session.');
    }

    if (!customLauncher && entry.browser && entry.context && entry.page && !(await isOnPortalLoginPage(entry.page))) {
      activeSessions.delete(entry.filingSessionId);
      if (entry.expiryTimer) {
        clearTimeout(entry.expiryTimer);
        entry.expiryTimer = null;
      }
      const pooled = await PortalBrowserPool.storeWarmSession({
        workspaceId: entry.workspaceId,
        ownerKey: entry.ownerKey,
        gstin: entry.gstin,
        browser: entry.browser,
        context: entry.context,
        page: entry.page
      }).catch(() => false);
      if (pooled) {
        entry.browser = null;
        entry.context = null;
        entry.page = null;
        return { closed: true };
      }
    }

    await cleanupSession(entry.filingSessionId);
    return { closed: true };
  }

  static async shutdownAll() {
    const ids = Array.from(activeSessions.keys());
    await Promise.all(ids.map((id) => cleanupSession(id)));
    await PortalBrowserPool.shutdownAll();
  }
}

Gstr3bPortalFilingService._test = {
  activeSessions,
  extractArnFromText,
  setCustomLauncher: (launcher) => {
    customLauncher = launcher;
  },
  reset: async () => {
    customLauncher = null;
    await Gstr3bPortalFilingService.shutdownAll();
  }
};

module.exports = Gstr3bPortalFilingService;
