'use strict';

/**
 * GSTR-3B Zero-Liability Offset RPA Bot
 * Automates Table 6.1 "Post Credit to Ledger" on the GST Portal (gst.gov.in)
 * when statutory tax liability is ₹0 and Table 4 eligible ITC is positive.
 *
 * Designed as a resilient, enterprise-grade Headless RPA module:
 * - Uses installed system Chrome via Playwright
 * - Uses active authenticated portal session cookies (no credential scraping)
 * - Auto-detects session expiration & handles in-flow portal login
 * - Autonomous multi-stage navigation across Return Dashboard, GSTR-3B, and Table 6.1
 * - Safe timeouts, real-time diagnostic logging, and graceful resource cleanup
 */

const path = require('path');
const fs = require('fs');

let playwrightModule = null;
try {
  playwrightModule = require('playwright');
} catch {
  playwrightModule = null;
}

const logger = require('../../utils/logger');

async function injectBotBanner(page, bannerText, bannerColor = '#059669') {
  await page.evaluate(({ text, color }) => {
    let banner = document.getElementById('gst-bot-guide');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'gst-bot-guide';
      document.body.prepend(banner);
    }
    banner.style.cssText = `position:fixed;top:0;left:0;right:0;background:${color};color:white;padding:12px 20px;font-size:15px;font-weight:600;text-align:center;z-index:9999999;box-shadow:0 4px 10px rgba(0,0,0,0.3);`;
    banner.innerHTML = text;
  }, { text: bannerText, color: bannerColor }).catch(() => {});
}

async function fillPortalLoginAndWait(page, context, {
  gstin,
  username,
  password,
  headless,
  waitTimeoutMs = 60000,
  bannerMessage,
  onCookies = null
}) {
  if (!username || !password) {
    const err = new Error(
      'GST Portal session has expired or cookies are missing. Please configure GST Portal credentials in Settings or log in to refresh session.'
    );
    err.code = 'PORTAL_CREDENTIALS_MISSING';
    throw err;
  }

  if (headless) {
    const err = new Error(
      'GST Portal login requires interactive CAPTCHA entry (or valid cached session cookies). Headless automation cannot solve CAPTCHA.'
    );
    err.code = 'CAPTCHA_REQUIRED';
    throw err;
  }

  const userField = page.locator('input#username, input[name="user_name"], input[placeholder*="Username" i]').first();
  const passField = page.locator('input[type="password"], input#user_pass, input[name="user_pass"], input[placeholder*="Password" i]').first();

  await userField.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
  if (await userField.isVisible().catch(() => false)) {
    await userField.click().catch(() => {});
    await userField.fill(username).catch(() => {});
  }

  await passField.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  if (await passField.isVisible().catch(() => false)) {
    await passField.click().catch(() => {});
    await passField.fill(password).catch(() => {});
    const curPass = await passField.inputValue().catch(() => '');
    if (!curPass && password) {
      await passField.pressSequentially(password, { delay: 40 }).catch(() => {});
    }
  }

  const captchaField = page.locator('input#captcha, input[name="captcha"], input[placeholder*="Characters" i]').first();
  if (await captchaField.isVisible({ timeout: 2000 }).catch(() => false)) {
    await captchaField.evaluate((el) => { el.style.border = '3px solid #10b981'; }).catch(() => {});
    await captchaField.focus().catch(() => {});
  }

  await injectBotBanner(page, bannerMessage, '#4f46e5');
  logger.info('Gstr3bOffsetBot: Waiting for user CAPTCHA entry and portal login...', {
    gstin,
    waitTimeoutSec: Math.round(waitTimeoutMs / 1000)
  });

  const navSuccess = await page.waitForURL((url) => !url.href.includes('/login'), { timeout: waitTimeoutMs })
    .then(() => true)
    .catch(() => false);

  if (!navSuccess || page.url().includes('/login')) {
    return false;
  }

  logger.info('Gstr3bOffsetBot: Logged in successfully! Capturing session cookies.');
  const capturedCookies = await context.cookies().catch(() => []);
  if (typeof onCookies === 'function' && capturedCookies.length > 0) {
    try { await onCookies(capturedCookies); } catch {}
  }

  await page.waitForLoadState('domcontentloaded').catch(() => {});
  return true;
}

function isOffsetConfirmationText(text) {
  return /(credit.*posted|posted to (the )?ledger|offset.*success|offset completed)/i.test(String(text || ''));
}

async function markGstr3bPrepareButton(page) {
  return page.evaluate(() => {
    document.querySelectorAll('[data-rpa-gstr3b-prepare]').forEach((el) => {
      el.removeAttribute('data-rpa-gstr3b-prepare');
    });

    const candidates = Array.from(document.querySelectorAll('button, a')).filter((el) => {
      const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!/^prepare\s+online$/i.test(txt)) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && !el.disabled;
    });

    for (const btn of candidates) {
      let node = btn.parentElement;
      for (let depth = 0; depth < 6 && node && node !== document.body; depth += 1) {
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
  }).catch(() => false);
}

class Gstr3bOffsetBot {
  /**
   * Check if Playwright automation engine is available
   * @returns {boolean}
   */
  static isAvailable() {
    return playwrightModule !== null && typeof playwrightModule.chromium?.launch === 'function';
  }

  /**
   * Sanitizes a single cookie object so it strictly satisfies Chrome DevTools / Playwright rules.
   * @param {Object} c
   * @param {string} defaultDomain
   * @returns {Object|null}
   */
  static sanitizeCookie(c, defaultDomain = '.gst.gov.in') {
    if (!c || typeof c !== 'object') return null;
    const rawName = String(c.name || '');
    const rawValue = String(c.value || '');

    // Reject control characters, newlines, semicolons before trimming
    if (/[\r\n;\0]/.test(rawName) || /[\r\n;\0]/.test(rawValue)) return null;

    const name = rawName.trim();
    const value = rawValue.trim();
    if (!name || !value) return null;

    let domain = String(c.domain || defaultDomain).trim().toLowerCase();
    domain = domain.replace(/^https?:\/\//i, '');
    if (domain.includes(':')) domain = domain.split(':')[0];
    if (domain !== 'gst.gov.in' && !domain.endsWith('.gst.gov.in')) domain = '.gst.gov.in';

    const path = String(c.path || '/').trim() || '/';
    const clean = { name, value, domain, path };

    if (typeof c.secure === 'boolean') clean.secure = c.secure;
    if (typeof c.httpOnly === 'boolean') clean.httpOnly = c.httpOnly;

    if (typeof c.sameSite === 'string') {
      const s = c.sameSite.toLowerCase();
      if (s === 'strict') clean.sameSite = 'Strict';
      else if (s === 'lax') clean.sameSite = 'Lax';
      else if (s === 'none') {
        clean.sameSite = 'None';
        clean.secure = true;
      }
    }

    if (typeof c.expires === 'number' && !isNaN(c.expires) && c.expires > 0) {
      clean.expires = c.expires > 1e11 ? Math.floor(c.expires / 1000) : Math.floor(c.expires);
    }

    return clean;
  }

  /**
   * Normalize and map cookie array for Playwright browser context.
   * Ensures domain coverage across all *.gst.gov.in subdomains.
   * @param {Array|string} rawCookies
   * @param {string} domain
   * @returns {Array}
   */
  static normalizeCookies(rawCookies, domain = '.gst.gov.in') {
    if (!rawCookies) return [];
    const list = [];
    const seen = new Set();

    const pushClean = (cookieObj) => {
      const clean = this.sanitizeCookie(cookieObj, domain);
      if (!clean) return;
      const key = `${clean.name}@${clean.domain}${clean.path}`;
      if (!seen.has(key)) {
        seen.add(key);
        list.push(clean);
      }
    };

    if (typeof rawCookies === 'string') {
      rawCookies
        .split(';')
        .map(pair => pair.trim())
        .filter(Boolean)
        .forEach(pair => {
          const eqIdx = pair.indexOf('=');
          if (eqIdx !== -1) {
            pushClean({
              name: pair.slice(0, eqIdx).trim(),
              value: pair.slice(eqIdx + 1).trim(),
              domain,
              path: '/'
            });
          }
        });
      return list;
    }

    if (Array.isArray(rawCookies)) {
      for (const c of rawCookies) {
        if (!c || !c.name || !c.value) continue;
        pushClean(c);
        // If domain is specific to a subdomain (e.g. services.gst.gov.in), also provide wildcard .gst.gov.in
        const cookieDomain = c.domain || domain;
        if (cookieDomain !== '.gst.gov.in' && typeof cookieDomain === 'string' && cookieDomain.includes('gst.gov.in')) {
          pushClean({
            ...c,
            domain: '.gst.gov.in'
          });
        }
      }
      return list;
    }
    return [];
  }

  /**
   * Executes automated Table 6.1 "Post Credit to Ledger" on gst.gov.in
   *
   * @param {Object} options
   * @param {string} options.gstin - Taxpayer 15-character GSTIN
   * @param {string} options.period - MMYYYY (e.g. '102026')
   * @param {Array|string} [options.cookies] - Active portal session cookies
   * @param {string} [options.username] - GST portal username
   * @param {string} [options.password] - GST portal password
   * @param {boolean} [options.headless=true] - Run without GUI window
   * @param {number} [options.timeoutMs=35000] - Operation timeout in milliseconds
   * @param {Function} [options.onCookies] - Callback when fresh session cookies captured
   * @returns {Promise<{ success: boolean, status: string, message: string }>}
   */
  static async executeZeroTaxOffset(options = {}) {
    const {
      gstin,
      period,
      cookies = [],
      username = null,
      password = null,
      headless = true,
      timeoutMs = 35000,
      maxDurationMs = 85000,
      onCookies = null
    } = options;

    if (!gstin || !period) {
      throw new Error('GSTIN and return period (MMYYYY) are required for RPA offset execution.');
    }

    if (!this.isAvailable()) {
      throw new Error('Playwright RPA automation engine is not installed or available on this system.');
    }

    const normCookies = this.normalizeCookies(cookies);
    const loopDurationMs = Math.min(110000, Math.max(15000, Number(maxDurationMs) || 85000));
    logger.info('Starting Gstr3bOffsetBot RPA execution', {
      gstin,
      period,
      cookieCount: normCookies.length,
      headless,
      loopDurationMs,
      hasCredentials: Boolean(username && password)
    });

    let browser = null;
    let context = null;

    try {
      // Launch using system Chrome channel for best compatibility with anti-bot headers
      const launchOptions = {
        headless,
        channel: 'chrome',
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-blink-features=AutomationControlled'
        ]
      };

      try {
        browser = await playwrightModule.chromium.launch(launchOptions);
      } catch (launchErr) {
        // Fallback to default bundled chromium if system chrome channel is unavailable
        logger.warn('System Chrome launch failed; falling back to bundled chromium', { error: launchErr.message });
        delete launchOptions.channel;
        browser = await playwrightModule.chromium.launch(launchOptions);
      }

      context = await browser.newContext({
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        viewport: { width: 1366, height: 768 }
      });

      let validCookiesAdded = 0;
      if (normCookies.length > 0) {
        for (const cookie of normCookies) {
          try {
            await context.addCookies([cookie]);
            validCookiesAdded++;
          } catch (cookieErr) {
            logger.warn('Skipping invalid cookie during RPA restore', {
              name: cookie?.name,
              domain: cookie?.domain,
              error: cookieErr.message
            });
          }
        }
      }
      logger.info(`Gstr3bOffsetBot restored ${validCookiesAdded}/${normCookies.length} session cookies into browser context`);

      const page = await context.newPage();
      page.setDefaultTimeout(timeoutMs);

      async function navigateToTable6AndOffset(p, retPeriod) {
        logger.info('Gstr3bOffsetBot: Starting autonomous Table 6.1 navigation loop...', { loopDurationMs });

        // Period details calculation
        const mNum = parseInt(retPeriod.slice(0, 2), 10);
        const yNum = parseInt(retPeriod.slice(2), 10);
        const fyStart = mNum >= 4 ? yNum : yNum - 1;
        const fyEndShort = String((fyStart + 1) % 100).padStart(2, '0');
        const fyStr = `${fyStart}-${fyEndShort}`; // e.g. "2026-27"
        const fyFullStr = `${fyStart}-${fyStart + 1}`; // e.g. "2026-2027"
        const monthNames = {
          '01': 'January', '02': 'February', '03': 'March', '04': 'April',
          '05': 'May', '06': 'June', '07': 'July', '08': 'August',
          '09': 'September', '10': 'October', '11': 'November', '12': 'December'
        };
        const targetMonthName = monthNames[retPeriod.slice(0, 2)] || 'October';
        const targetMonthNum = retPeriod.slice(0, 2);

        await injectBotBanner(
          p,
          '🤖 <b>GST Compliance Bot:</b> Automating Table 6.1 (Make Payment)... Bot is clicking through to credit ledger offset!'
        );

        const startTime = Date.now();
        let offsetSuccess = false;
        let didTriggerPostCredit = false;
        let lastLoggedTick = 0;

        while (Date.now() - startTime < loopDurationMs) {
          // Multi-tab guard: if any link opened a new tab, switch active page to newest tab and close stale tabs
          const openPages = context.pages().filter(pg => !pg.isClosed());
          if (openPages.length > 1) {
            p = openPages[openPages.length - 1];
            await p.bringToFront().catch(() => {});
            for (let i = 0; i < openPages.length - 1; i++) {
              await openPages[i].close().catch(() => {});
            }
          }

          const currentUrl = p.url();
          const elapsedSec = Math.round((Date.now() - startTime) / 1000);

          if (elapsedSec - lastLoggedTick >= 3) {
            lastLoggedTick = elapsedSec;
            logger.info(`Gstr3bOffsetBot loop [${elapsedSec}s]: URL=${currentUrl}`);
          }

          // Check 0a: If on public homepage (www.gst.gov.in), navigate directly to login page!
          if (currentUrl.includes('www.gst.gov.in') && !currentUrl.includes('/services/')) {
            logger.info('Gstr3bOffsetBot detected public homepage (www.gst.gov.in); navigating to login page...');
            const homeLoginBtn = p.locator('a:has-text("Login"), a:has-text("LOGIN"), button:has-text("Login")').first();
            if (await homeLoginBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
              await homeLoginBtn.evaluate(el => el.removeAttribute('target')).catch(() => {});
              await homeLoginBtn.click().catch(() => {});
            } else {
              await p.goto('https://services.gst.gov.in/services/login', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
            }
            await p.waitForTimeout(2000);
            continue;
          }

          // Check 0: Has session expired or landed on Login screen?
          const isLoginScreen = currentUrl.includes('/login') ||
            await p.locator('input#username, input[type="password"]').first().isVisible({ timeout: 200 }).catch(() => false);

          if (isLoginScreen) {
            logger.info('Gstr3bOffsetBot detected login screen inside navigation loop...');
            const remainingWait = Math.max(15000, loopDurationMs - (Date.now() - startTime));
            const loggedIn = await fillPortalLoginAndWait(p, context, {
              gstin,
              username,
              password,
              headless,
              waitTimeoutMs: remainingWait,
              bannerMessage: '🤖 <b>GST Compliance Assistant:</b> Username & Password auto-filled! Please enter the <b>CAPTCHA</b> characters and click <b>LOGIN</b>.',
              onCookies
            });
            await p.waitForTimeout(loggedIn ? 2000 : 1000);
            continue;
          }

          // Check 1: Is offset already complete? (Enabled PROCEED TO FILE button or confirmation banner)
          const proceedToFile = p.locator(
            'button:has-text("PROCEED TO FILE"):not([disabled]):not(.disabled), button:has-text("Proceed to File"):not([disabled]):not(.disabled)'
          ).first();
          if (
            (await proceedToFile.isVisible({ timeout: 300 }).catch(() => false)) &&
            (await proceedToFile.isEnabled().catch(() => false))
          ) {
            logger.info('Gstr3bOffsetBot: [PROCEED TO FILE] is enabled. Table 6.1 offset confirmed complete!');
            offsetSuccess = true;
            break;
          }

          const successAlert = p.locator('text="Credit posted to ledger successfully", text="posted to ledger successfully", text="Offset successful"').first();
          if (await successAlert.isVisible({ timeout: 300 }).catch(() => false)) {
            logger.info('Gstr3bOffsetBot: Success alert detected! Credit posted to ledger.');
            offsetSuccess = true;
            break;
          }

          // Check 2: Confirmation modal YES button
          const yesBtn = p.locator('.modal-dialog button:has-text("YES"), .modal-dialog button:has-text("Yes"), button#confirm_yes, button.btn-confirm').first();
          if (await yesBtn.isVisible({ timeout: 300 }).catch(() => false)) {
            logger.info('Gstr3bOffsetBot: Confirmation modal visible; clicking [YES]...');
            didTriggerPostCredit = true;
            await yesBtn.click().catch(() => {});
            await p.waitForTimeout(2500);
            continue;
          }

          // Check 2b: Modal OK button — treat as offset success ONLY after post-credit was triggered or modal confirms credit posting
          const modalDialog = p.locator('.modal-dialog:visible').first();
          const modalOkBtn = modalDialog.locator('button:has-text("OK"), button:has-text("Ok")').first();
          if (await modalOkBtn.isVisible({ timeout: 300 }).catch(() => false)) {
            const modalText = await modalDialog.innerText().catch(() => '');
            const confirmedOffset = didTriggerPostCredit || isOffsetConfirmationText(modalText);
            logger.info('Gstr3bOffsetBot: Modal OK button visible; clicking [OK]...', { confirmedOffset });
            await modalOkBtn.click().catch(() => {});
            await p.waitForTimeout(2000);
            if (confirmedOffset) {
              offsetSuccess = true;
              break;
            }
            continue;
          }

          // Check 3: Table 6.1 MAKE PAYMENT / POST CREDIT TO LEDGER button
          const postCreditBtn = p.locator(
            'button:has-text("MAKE PAYMENT/POST CREDIT TO LEDGER"), button:has-text("Make Payment/Post Credit to Ledger"), button:has-text("POST CREDIT TO LEDGER"), button:has-text("Post Credit to Ledger"), button#btn_make_payment, button#btnMakePayment'
          ).first();
          if (await postCreditBtn.isVisible({ timeout: 300 }).catch(() => false)) {
            logger.info('Gstr3bOffsetBot: Found [MAKE PAYMENT/POST CREDIT TO LEDGER]; clicking...');
            didTriggerPostCredit = true;
            await postCreditBtn.scrollIntoViewIfNeeded().catch(() => {});
            await postCreditBtn.click().catch(() => {});
            await p.waitForTimeout(2000);
            continue;
          }

          // Check 4: PROCEED TO PAYMENT on GSTR-3B summary page
          const proceedToPayment = p.locator('button:has-text("PROCEED TO PAYMENT"), button:has-text("Proceed to Payment"), button#proceed_to_payment, [ng-click*="proceedToPayment"]').first();
          if (await proceedToPayment.isVisible({ timeout: 300 }).catch(() => false)) {
            logger.info('Gstr3bOffsetBot: Found [PROCEED TO PAYMENT]; clicking...');
            await proceedToPayment.scrollIntoViewIfNeeded().catch(() => {});
            await proceedToPayment.click().catch(() => {});
            await p.waitForTimeout(2500);
            continue;
          }

          // Check 5: Table 6.1 tile click if present
          const table6Tile = p.locator('text="6.1 Payment of tax"').first();
          if (await table6Tile.isVisible({ timeout: 300 }).catch(() => false)) {
            logger.info('Gstr3bOffsetBot: Clicking Table 6.1 Payment of tax tile...');
            await table6Tile.click().catch(() => {});
            await p.waitForTimeout(2000);
            continue;
          }

          // Check 6: Nil return questionnaire modal (Select "No")
          const nilRadioNo = p.locator('input[type="radio"][value="N"], input[type="radio"]#no, label:has-text("No") input[type="radio"]').first();
          if (await nilRadioNo.isVisible({ timeout: 200 }).catch(() => false)) {
            logger.info('Gstr3bOffsetBot: Nil return question detected, selecting No...');
            await nilRadioNo.check().catch(() => {});
            const nextBtn = p.locator('button:has-text("NEXT"), button:has-text("Next")').first();
            if (await nextBtn.isVisible({ timeout: 500 }).catch(() => false)) {
              await nextBtn.click().catch(() => {});
              await p.waitForTimeout(2000);
              continue;
            }
          }

          // Check 7: PREPARE ONLINE strictly scoped to the GSTR-3B card (never GSTR-1)
          const foundGstr3bPrepare = await markGstr3bPrepareButton(p);
          if (foundGstr3bPrepare) {
            logger.info('Gstr3bOffsetBot: Found scoped GSTR-3B tile; clicking [PREPARE ONLINE]...');
            await p.locator('[data-rpa-gstr3b-prepare="1"]').first().click().catch(() => {});
            await p.waitForTimeout(3000);
            continue;
          }

          // Check 8: SEARCH button on Return Dashboard
          const searchBtn = p.locator('button#search, button:has-text("SEARCH"), button:has-text("Search"), input[value="SEARCH"], input[value="Search"]').first();
          if (await searchBtn.isVisible({ timeout: 300 }).catch(() => false)) {
            const fySelect = p.locator('select#fin_year, select[name="fin_year"], select[ng-model*="fin_year"]').first();
            if (await fySelect.isVisible({ timeout: 300 }).catch(() => false)) {
              await fySelect.selectOption({ label: fyStr }).catch(() => {});
              await fySelect.selectOption({ label: fyFullStr }).catch(() => {});
              await fySelect.selectOption({ value: fyStr }).catch(() => {});
            }

            const qtrSelect = p.locator('select#quarter, select[name="quarter"], select[ng-model*="quarter"]').first();
            if (await qtrSelect.isVisible({ timeout: 300 }).catch(() => false)) {
              const qtrNum = mNum <= 3 ? 4 : mNum <= 6 ? 1 : mNum <= 9 ? 2 : 3;
              const qtrLabel = `Quarter ${qtrNum}`;
              await qtrSelect.selectOption({ label: qtrLabel }).catch(() => {});
              await qtrSelect.selectOption({ value: String(qtrNum) }).catch(() => {});
            }

            const monSelect = p.locator('select#mon, select#ret_period, select[name="mon"], select[name="ret_period"], select[ng-model*="period"]').first();
            if (await monSelect.isVisible({ timeout: 300 }).catch(() => false)) {
              await monSelect.selectOption({ label: targetMonthName }).catch(() => {});
              await monSelect.selectOption({ value: targetMonthNum }).catch(() => {});
              await monSelect.selectOption({ value: targetMonthName }).catch(() => {});
              await monSelect.selectOption({ value: retPeriod }).catch(() => {});
            }

            logger.info('Gstr3bOffsetBot: Found SEARCH on Return Dashboard; clicking...');
            await searchBtn.click().catch(() => {});
            await p.waitForTimeout(3000);
            continue;
          }

          // Check 9: Modal dialogs / notices (Remind Me Later, Close)
          const remindBtn = p.locator(
            'button:has-text("Remind Me Later"), button:has-text("REMIND ME LATER"), ' +
            'button:has-text("CONTINUE TO DASHBOARD"), button:has-text("Continue to Dashboard"), ' +
            'button:has-text("CLOSE"), button:has-text("Close"), .modal-dialog button.close'
          ).first();
          if (await remindBtn.isVisible({ timeout: 300 }).catch(() => false)) {
            logger.info('Gstr3bOffsetBot: Dismissing notice modal...');
            await remindBtn.click().catch(() => {});
            await p.waitForTimeout(1000);
            continue;
          }

          // Check 10: File Returns / Return Dashboard button/card on authenticated dashboard
          const isAuthDashboard = currentUrl.includes('fowelcome') || currentUrl.includes('/auth/dashboard') || currentUrl.includes('/auth/');
          if (isAuthDashboard) {
            const fileReturnsBtn = p.locator(
              'button:has-text("FILE RETURNS"), a:has-text("FILE RETURNS"), ' +
              'button:has-text("File Returns"), a:has-text("File Returns"), ' +
              'button:has-text("RETURN DASHBOARD"), a:has-text("RETURN DASHBOARD"), ' +
              'button:has-text("Return Dashboard"), a:has-text("Return Dashboard"), ' +
              'button:has-text("RETURNS DASHBOARD"), a:has-text("RETURNS DASHBOARD"), ' +
              'button:has-text("Returns Dashboard"), a:has-text("Returns Dashboard"), ' +
              'a[href*="returns/auth/dashboard"]'
            ).first();
            if (await fileReturnsBtn.isVisible({ timeout: 400 }).catch(() => false)) {
              logger.info('Gstr3bOffsetBot: Found [FILE RETURNS / RETURN DASHBOARD]; clicking...');
              await fileReturnsBtn.evaluate(el => el.removeAttribute('target')).catch(() => {});
              await fileReturnsBtn.click().catch(() => {});
              await p.waitForTimeout(3000);
              continue;
            }
          }

          // Check 11: Top navbar "Services" dropdown to reach Returns Dashboard
          const servicesMenu = p.locator('nav a:has-text("Services"), .navbar a:has-text("Services"), a.dropdown-toggle:has-text("Services"), a:has-text("Services")').first();
          if (await servicesMenu.isVisible({ timeout: 300 }).catch(() => false)) {
            await servicesMenu.click().catch(() => {});
            await p.waitForTimeout(400);
            const returnsSub = p.locator('a:has-text("Returns")').first();
            if (await returnsSub.isVisible({ timeout: 400 }).catch(() => false)) {
              await returnsSub.click().catch(() => {});
              await p.waitForTimeout(400);
            }
            const returnsDash = p.locator('a:has-text("Returns Dashboard"), a:has-text("Return Dashboard")').first();
            if (await returnsDash.isVisible({ timeout: 400 }).catch(() => false)) {
              logger.info('Gstr3bOffsetBot: Clicking navbar Returns Dashboard link...');
              await returnsDash.evaluate(el => el.removeAttribute('target')).catch(() => {});
              await returnsDash.click().catch(() => {});
              await p.waitForTimeout(3000);
              continue;
            }
          }

          await p.waitForTimeout(1000);
        }

        if (!offsetSuccess) {
          try {
            const scratchDir = path.resolve('scratch');
            if (!fs.existsSync(scratchDir)) {
              fs.mkdirSync(scratchDir, { recursive: true });
            }
            const snapPath = path.join(scratchDir, 'gstr3b_offset_timeout.png');
            await p.screenshot({ path: snapPath, fullPage: true }).catch(() => {});
            logger.info(`Gstr3bOffsetBot diagnostic screenshot saved to: ${snapPath}`);
          } catch {}

          throw new Error(`Table 6.1 offset could not be completed automatically within ${Math.round(loopDurationMs / 1000)} seconds.`);
        }
      }

      const isUnauthenticated = validCookiesAdded === 0;

      if (isUnauthenticated) {
        const loginUrl = 'https://services.gst.gov.in/services/login';
        logger.info('No active portal cookies; navigating to GST portal login page', { url: loginUrl, gstin });
        await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });

        await fillPortalLoginAndWait(page, context, {
          gstin,
          username,
          password,
          headless,
          waitTimeoutMs: 60000,
          bannerMessage: '🤖 <b>GST Compliance Assistant:</b> Username & Password auto-filled! Please enter the <b>CAPTCHA</b> characters and click <b>LOGIN</b>.',
          onCookies
        });

        if (page.url().includes('fowelcome')) {
          const remindBtn = page.locator('button:has-text("Remind Me Later"), button:has-text("REMIND ME LATER"), button:has-text("Close")').first();
          if (await remindBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
            await remindBtn.click().catch(() => {});
          }
        }

        await navigateToTable6AndOffset(page, period);
      } else {
        logger.info('Gstr3bOffsetBot navigating with cached cookies...');
        const startPortalUrl = 'https://services.gst.gov.in/services/auth/dashboard';
        await page.goto(startPortalUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
        await page.waitForTimeout(2000);

        const curUrl = page.url();
        const isPublicHome = curUrl.includes('www.gst.gov.in') && !curUrl.includes('/services/');
        const isLoginVisible = await page.locator('#username, input[name="user_name"]').first().isVisible({ timeout: 2000 }).catch(() => false);

        if (isPublicHome || isLoginVisible || curUrl.includes('/login')) {
          if (isPublicHome && !curUrl.includes('/login')) {
            logger.info('Cached cookies redirected to public homepage; navigating to login page...');
            await page.goto('https://services.gst.gov.in/services/login', { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
            await page.waitForTimeout(1000);
          }

          await fillPortalLoginAndWait(page, context, {
            gstin,
            username,
            password,
            headless,
            waitTimeoutMs: 60000,
            bannerMessage: '🤖 <b>GST Compliance Assistant:</b> Session expired. Credentials auto-filled! Please enter <b>CAPTCHA</b> and click <b>LOGIN</b>.',
            onCookies
          });
        }

        await navigateToTable6AndOffset(page, period);
      }

      logger.info('Gstr3bOffsetBot: Table 6.1 credit successfully posted to ledger! Status is confirmed OFFSET', {
        gstin,
        period
      });

      const freshCookies = await context.cookies().catch(() => []);

      return {
        success: true,
        status: 'OFFSET',
        message: 'Table 4 ITC successfully posted to Electronic Credit Ledger (PMT-02) via RPA automation.',
        cookies: freshCookies
      };

    } catch (err) {
      logger.error('Gstr3bOffsetBot execution failed', { error: err.message, gstin, period });
      throw err;
    } finally {
      if (context) {
        await context.close().catch(() => {});
      }
      if (browser) {
        await browser.close().catch(() => {});
      }
    }
  }
}

Gstr3bOffsetBot._test = {
  isOffsetConfirmationText,
  markGstr3bPrepareButton
};

module.exports = Gstr3bOffsetBot;
