'use strict';

/**
 * Interactive GST Portal Login & CAPTCHA Session Service
 *
 * Bridges headless Playwright browser login with the web UI so users on any
 * deployment (including headless Linux/cloud servers) can log into
 * services.gst.gov.in by solving the official CAPTCHA directly in an in-app modal.
 *
 * Security invariants:
 * - Never bypasses or auto-solves CAPTCHA; only renders the official CAPTCHA
 *   image for human entry.
 * - Every loginSessionId is a UUID strictly bound to (workspaceId, ownerKey).
 * - Plaintext passwords are never persisted in session memory longer than needed
 *   or returned to clients; optional storage uses Workspace AES-256-GCM vault.
 */

const crypto = require('node:crypto');
const logger = require('../../utils/logger');
const ApiError = require('../../utils/apiError');
const Workspace = require('../../models/Workspace');
const Gstr3bOffsetBot = require('./gstr3bOffsetBot');
const PortalBrowserPool = require('./portalBrowserPool');

const GST_LOGIN_URL = 'https://services.gst.gov.in/services/login';
const SESSION_TTL_MS = 3 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 20;

const SELECTORS = {
  username: 'input#username:visible, input[name="user_name"]:visible, input[placeholder*="Username" i]:visible',
  password: 'input#user_pass:visible, input[name="user_pass"]:visible, input[type="password"]:visible, input[placeholder*="Password" i]:visible',
  captchaInput: 'input#captcha:visible, input[name="captcha"]:visible, input[placeholder*="Characters" i]:visible',
  captchaImg: 'img#imgCaptcha:visible, img[src*="captcha" i]:visible, .captcha img:visible, img[alt*="captcha" i]:visible',
  captchaImgDom: 'img#imgCaptcha, img[src*="captcha" i], .captcha img, img[alt*="captcha" i]',
  refreshBtn: 'a#captcha_refresh:visible, button[title*="Refresh" i]:visible, [ng-click*="captcha" i]:visible, a:has-text("Refresh"):visible, .fa-refresh:visible',
  loginBtn: 'button[type="submit"]:has-text("LOGIN"):visible, button:has-text("LOGIN"):visible, button:has-text("Login"):visible, button#loginBtn:visible',
  portalError: 'span.err:visible, .err-msg:visible, .alert-danger:visible, #errorMsg:visible, .text-danger:visible, [ng-show*="err"]:visible'
};

let playwrightModule = null;
try {
  playwrightModule = require('playwright');
} catch {
  playwrightModule = null;
}

const activeSessions = new Map();
let customLauncher = null;
let standbySession = null;
let standbyPromise = null;
const STANDBY_TTL_MS = 2 * 60 * 1000;

async function clearStandby() {
  if (!standbySession) return;
  const old = standbySession;
  standbySession = null;
  if (old.timer) clearTimeout(old.timer);
  if (old.context) await old.context.close().catch(() => {});
  if (old.browser && old.ownsBrowser !== false) {
    await old.browser.close().catch(() => {});
  }
}

function buildOwnerKey(workspaceId, userId, sessionId) {
  return `${String(workspaceId || '')}:${String(userId || sessionId || 'anon')}`;
}

function getEffectivePlaywright() {
  if (customLauncher) return customLauncher;
  return playwrightModule;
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
  if (entry.browser && entry.ownsBrowser !== false) {
    await entry.browser.close().catch(() => {});
  }
  entry.browser = null;
  entry.page = null;
}

async function cleanupSession(loginSessionId) {
  const entry = activeSessions.get(loginSessionId);
  if (!entry) return;
  activeSessions.delete(loginSessionId);
  await closeSessionResources(entry);
}

function scheduleExpiry(entry) {
  if (entry.expiryTimer) {
    clearTimeout(entry.expiryTimer);
  }
  entry.expiresAt = Date.now() + SESSION_TTL_MS;
  entry.expiryTimer = setTimeout(() => {
    void cleanupSession(entry.loginSessionId);
  }, SESSION_TTL_MS);
  if (typeof entry.expiryTimer.unref === 'function') {
    entry.expiryTimer.unref();
  }
}

async function launchBrowser({ headless = true } = {}) {
  const pw = getEffectivePlaywright();
  if (!pw?.chromium) {
    throw ApiError.providerError(
      'Playwright browser engine is not available on this server. Please use the CandidTax Chrome Extension to sync GST Portal cookies.',
      503
    );
  }

  const doLaunch = async () => {
    const launchOptions = {
      headless: Boolean(headless),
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
      logger.warn('System Chrome launch failed in PortalAuthSession; falling back to bundled chromium', {
        error: err.message
      });
      delete launchOptions.channel;
      return pw.chromium.launch(launchOptions);
    }
  };

  if (customLauncher) {
    return doLaunch();
  }
  return PortalBrowserPool.getSharedBrowser(doLaunch, { headless });
}

async function waitAndCaptureCaptcha(page, timeoutMs = 15000) {
  const captchaImg = page.locator(SELECTORS.captchaImg).first();
  await captchaImg.waitFor({ state: 'visible', timeout: timeoutMs });

  await page.waitForFunction(
    (selector) => {
      const imgs = Array.from(document.querySelectorAll(selector));
      const img = imgs.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      return Boolean(img && img.complete && img.naturalWidth > 0);
    },
    SELECTORS.captchaImgDom,
    { timeout: timeoutMs }
  ).catch(() => {});

  // Fast-path: extract PNG directly from loaded <img> via canvas (~5ms vs screenshot IPC wait)
  if (typeof page.evaluate === 'function') {
    const dataUrl = await page
      .evaluate((selector) => {
        const imgs = Array.from(document.querySelectorAll(selector));
        const img = imgs.find((el) => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && el.complete && el.naturalWidth > 0;
        });
        if (!img) return null;
        try {
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth || img.width;
          canvas.height = img.naturalHeight || img.height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0);
          const url = canvas.toDataURL('image/png');
          return url && url.startsWith('data:image/png;base64,') && url.length > 100 ? url : null;
        } catch {
          return null;
        }
      }, SELECTORS.captchaImgDom)
      .catch(() => null);
    if (dataUrl) return dataUrl;
  }

  const pngBuffer = await captchaImg.screenshot({ type: 'png', animations: 'disabled' });
  if (!pngBuffer || pngBuffer.length === 0) {
    throw new Error('Could not capture GST Portal CAPTCHA image.');
  }
  return `data:image/png;base64,${pngBuffer.toString('base64')}`;
}

async function loadLoginPageAndCaptcha(page, usernameHint = '', { fieldTimeoutMs = 30000 } = {}) {
  // GST's login host occasionally resets the connection while Playwright is
  // navigating (the portal is behind a rotating edge/CDN). Retry transient
  // navigation failures with a fresh document load before treating CAPTCHA
  // initialization as unavailable.
  let navigationError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await page.goto(GST_LOGIN_URL, {
        waitUntil: attempt === 0 ? 'commit' : 'domcontentloaded',
        timeout: attempt === 0 ? 30000 : 25000
      });
      navigationError = null;
      break;
    } catch (err) {
      navigationError = err;
      if (attempt < 2) {
        await page.waitForTimeout(700 * (attempt + 1)).catch(() => {});
      }
    }
  }
  if (navigationError) throw navigationError;

  const userField = page.locator(SELECTORS.username).first();
  await userField.waitFor({ state: 'visible', timeout: fieldTimeoutMs });

  // Focus/click captcha field early so GST portal triggers lazy /services/captcha fetch immediately
  const captchaField = page.locator(SELECTORS.captchaInput).first();
  await captchaField.click().catch(() => {});
  if (usernameHint) {
    await userField.fill(usernameHint).catch(() => {});
  }

  return waitAndCaptureCaptcha(page, 18000);
}

function assertOwnedSession(loginSessionId, workspaceId, ownerKey) {
  if (!loginSessionId || typeof loginSessionId !== 'string') {
    throw ApiError.validationError('loginSessionId is required.');
  }
  const entry = activeSessions.get(loginSessionId.trim());
  if (!entry) {
    throw ApiError.sessionExpired(
      'Portal login session has expired or was closed. Please start a fresh CAPTCHA login.'
    );
  }
  if (String(entry.workspaceId) !== String(workspaceId) || entry.ownerKey !== ownerKey) {
    throw ApiError.forbidden('You are not authorized to access this portal login session.');
  }
  if (Date.now() > entry.expiresAt) {
    void cleanupSession(entry.loginSessionId);
    throw ApiError.sessionExpired('Portal login session expired. Please request a new CAPTCHA.');
  }
  return entry;
}

class PortalAuthSessionService {
  static async prewarmLoginStandby() {
    if (
      !customLauncher &&
      !PortalBrowserPool.isHeadlessServer() &&
      (process.env.GST_PORTAL_HEADLESS === 'false' || PortalBrowserPool.isPreferVisible())
    ) {
      return { warmed: false, reason: 'visible_mode' };
    }
    if (standbySession && !standbySession.page?.isClosed?.() && Date.now() - standbySession.readyAt < 90000) {
      return { warmed: true, cached: true };
    }
    if (standbyPromise) {
      return standbyPromise;
    }

    standbyPromise = (async () => {
      await clearStandby();
      let browser = null;
      let context = null;
      let ownsBrowser = false;
      try {
        browser = await launchBrowser({ headless: true });
        ownsBrowser = Boolean(customLauncher) || !PortalBrowserPool.isSharedBrowser(browser);
        context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
        if (!customLauncher) {
          await PortalBrowserPool.applyAntiDetect(context);
        }
        const page = await context.newPage();
        page.setDefaultTimeout(20000);
        await loadLoginPageAndCaptcha(page, '', { fieldTimeoutMs: 15000 });

        const entry = {
          browser,
          context,
          page,
          ownsBrowser,
          readyAt: Date.now(),
          timer: setTimeout(() => {
            if (standbySession === entry) {
              void clearStandby();
            }
          }, STANDBY_TTL_MS)
        };
        if (typeof entry.timer.unref === 'function') entry.timer.unref();
        standbySession = entry;
        return { warmed: true, cached: false };
      } catch (err) {
        if (context) await context.close().catch(() => {});
        if (browser && ownsBrowser) await browser.close().catch(() => {});
        logger.debug('Portal login standby warmup skipped', { error: err?.message });
        return { warmed: false };
      }
    })().finally(() => {
      standbyPromise = null;
    });

    return standbyPromise;
  }

  static async startLoginSession({ workspaceId, userId = null, sessionId = null, gstin = '', username = '' }) {
    if (!workspaceId) {
      throw ApiError.validationError('Workspace ID is required to start portal login.');
    }

    // Evict oldest session if pool reaches cap to prevent resource exhaustion
    if (activeSessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldestKey = activeSessions.keys().next().value;
      if (oldestKey) {
        await cleanupSession(oldestKey);
      }
    }

    const wsPromise = Workspace.findById(workspaceId);
    // If standby prewarm is nearly done, wait briefly (max 2.5s) to reuse it cleanly
    if (!standbySession && standbyPromise) {
      await Promise.race([standbyPromise, new Promise((r) => setTimeout(r, 2500))]).catch(() => {});
    }

    let consumedStandby = null;
    if (
      standbySession &&
      !standbySession.page?.isClosed?.() &&
      Date.now() - standbySession.readyAt < 90000
    ) {
      consumedStandby = standbySession;
      standbySession = null;
      if (consumedStandby.timer) {
        clearTimeout(consumedStandby.timer);
        consumedStandby.timer = null;
      }
    }

    const ws = await wsPromise;
    if (!ws) {
      if (consumedStandby) {
        if (consumedStandby.context) await consumedStandby.context.close().catch(() => {});
        if (consumedStandby.browser && consumedStandby.ownsBrowser !== false) {
          await consumedStandby.browser.close().catch(() => {});
        }
      }
      throw ApiError.notFound('Workspace not found.');
    }

    const resolvedUsername =
      String(username || ws.gstPortalCredentials?.username || ws.gstPortalSession?.username || '').trim();
    const hasSavedPassword = Boolean(ws.gstPortalCredentials?.passwordEnc);

    const canSwitchToVisible = !customLauncher && !PortalBrowserPool.isHeadlessServer();
    const initialHeadless = customLauncher
      ? true
      : PortalBrowserPool.isHeadlessServer()
      ? true
      : process.env.GST_PORTAL_HEADLESS === 'false'
      ? false
      : process.env.GST_PORTAL_HEADLESS === 'true'
      ? true
      : !PortalBrowserPool.isPreferVisible();

    let browser = consumedStandby?.browser || null;
    let context = consumedStandby?.context || null;
    let page = consumedStandby?.page || null;
    let ownsBrowser = consumedStandby
      ? consumedStandby.ownsBrowser
      : Boolean(customLauncher);

    try {
      let captchaImageBase64 = null;
      if (consumedStandby && page) {
        if (resolvedUsername) {
          const userField = page.locator(SELECTORS.username).first();
          await userField.fill(resolvedUsername).catch(() => {});
        }
        captchaImageBase64 = await waitAndCaptureCaptcha(page, 6000).catch(async () =>
          loadLoginPageAndCaptcha(page, resolvedUsername, { fieldTimeoutMs: 15000 })
        );
      } else {
        const openFresh = async (headlessMode) => {
          const b = await launchBrowser({ headless: headlessMode });
          const owns = Boolean(customLauncher) || !PortalBrowserPool.isSharedBrowser(b);
          const ctx = await b.newContext({ viewport: { width: 1366, height: 768 } });
          if (!customLauncher) {
            await PortalBrowserPool.applyAntiDetect(ctx);
          }
          const pg = await ctx.newPage();
          pg.setDefaultTimeout(25000);
          const fieldTimeoutMs = headlessMode && canSwitchToVisible ? 15000 : 30000;
          const img = await loadLoginPageAndCaptcha(pg, resolvedUsername, { fieldTimeoutMs });
          return { b, owns, ctx, pg, img };
        };

        try {
          const opened = await openFresh(initialHeadless);
          browser = opened.b;
          ownsBrowser = opened.owns;
          context = opened.ctx;
          page = opened.pg;
          captchaImageBase64 = opened.img;
        } catch (firstErr) {
          const msg = String(firstErr?.message || '');
          const isNetOffline = /ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED/i.test(msg);
          if (initialHeadless && canSwitchToVisible && !isNetOffline) {
            logger.warn('Headless GST portal CAPTCHA blocked or timed out; retrying with visible Chrome window', {
              workspaceId: String(workspaceId),
              error: msg
            });
            PortalBrowserPool.setPreferVisible(true);
            await PortalBrowserPool.resetSharedBrowser().catch(() => {});
            const opened = await openFresh(false);
            browser = opened.b;
            ownsBrowser = opened.owns;
            context = opened.ctx;
            page = opened.pg;
            captchaImageBase64 = opened.img;
          } else {
            throw firstErr;
          }
        }
      }

      const loginSessionId = crypto.randomUUID();
      const entry = {
        loginSessionId,
        workspaceId: String(workspaceId),
        ownerKey: buildOwnerKey(workspaceId, userId, sessionId),
        gstin: String(gstin || ws.gstin || '').trim().toUpperCase(),
        browser,
        context,
        page,
        ownsBrowser,
        expiresAt: Date.now() + SESSION_TTL_MS,
        expiryTimer: null,
        busy: false
      };

      scheduleExpiry(entry);
      activeSessions.set(loginSessionId, entry);

      // Silently pre-warm next standby login page in production so future CAPTCHA/refresh stays instant
      if (!customLauncher && process.env.NODE_ENV !== 'test') {
        setImmediate(() => {
          void PortalAuthSessionService.prewarmLoginStandby().catch(() => {});
        });
      }

      logger.info('Started interactive GST portal login CAPTCHA session', {
        workspaceId: entry.workspaceId,
        gstin: entry.gstin,
        hasSavedPassword,
        fromStandby: Boolean(consumedStandby)
      });

      return {
        loginSessionId,
        captchaImageBase64,
        username: resolvedUsername,
        hasSavedPassword,
        expiresAt: new Date(entry.expiresAt).toISOString()
      };
    } catch (err) {
      if (context) await context.close().catch(() => {});
      if (browser && ownsBrowser) {
        await browser.close().catch(() => {});
      } else if (!customLauncher && /timeout/i.test(String(err?.message || ''))) {
        await PortalBrowserPool.resetSharedBrowser().catch(() => {});
      }
      if (err instanceof ApiError) throw err;
      logger.error('Failed to initialize GST portal CAPTCHA login session', {
        workspaceId: String(workspaceId),
        error: err.message
      });
      throw ApiError.providerError(
        `Could not load GST Portal login CAPTCHA: ${err.message}`,
        502
      );
    }
  }

  static async refreshCaptcha({ loginSessionId, workspaceId, userId = null, sessionId = null }) {
    const ownerKey = buildOwnerKey(workspaceId, userId, sessionId);
    const entry = assertOwnedSession(loginSessionId, workspaceId, ownerKey);
    if (entry.busy) {
      throw ApiError.validationError('Portal login submission is currently in progress.');
    }

    entry.busy = true;
    try {
      const { page } = entry;
      let captchaImageBase64 = null;

      const refreshBtn = page.locator(SELECTORS.refreshBtn).first();
      if (await refreshBtn.isVisible({ timeout: 1200 }).catch(() => false)) {
        const previousImg = await waitAndCaptureCaptcha(page, 4000).catch(() => null);
        await refreshBtn.click().catch(() => {});
        const pollDeadline = Date.now() + 6000;
        while (Date.now() < pollDeadline) {
          await page.waitForTimeout(250);
          const nextImg = await waitAndCaptureCaptcha(page, 2500).catch(() => null);
          if (nextImg && nextImg !== previousImg) {
            captchaImageBase64 = nextImg;
            break;
          }
        }
      }

      if (!captchaImageBase64) {
        const userField = page.locator(SELECTORS.username).first();
        const currentUser = await userField.inputValue().catch(() => '');
        captchaImageBase64 = await loadLoginPageAndCaptcha(page, currentUser);
      }

      scheduleExpiry(entry);
      return {
        loginSessionId: entry.loginSessionId,
        captchaImageBase64,
        expiresAt: new Date(entry.expiresAt).toISOString()
      };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw ApiError.providerError(`Unable to refresh GST Portal CAPTCHA: ${err.message}`, 502);
    } finally {
      entry.busy = false;
    }
  }

  static async submitLogin({
    loginSessionId,
    workspaceId,
    userId = null,
    sessionId = null,
    username = '',
    password = '',
    captcha = '',
    saveCredentials = false
  }) {
    const ownerKey = buildOwnerKey(workspaceId, userId, sessionId);
    const entry = assertOwnedSession(loginSessionId, workspaceId, ownerKey);

    const cleanCaptcha = String(captcha || '').trim();
    if (!cleanCaptcha) {
      throw ApiError.validationError('Please enter the CAPTCHA characters shown in the image.');
    }

    if (entry.busy) {
      throw ApiError.validationError('Portal login submission is already in progress.');
    }

    const ws = await Workspace.findById(workspaceId);
    if (!ws) {
      await cleanupSession(entry.loginSessionId);
      throw ApiError.notFound('Workspace not found.');
    }

    const cleanUsername = String(
      username || ws.gstPortalCredentials?.username || ws.gstPortalSession?.username || ''
    ).trim();
    const resolvedPassword = String(password || ws.getPortalPassword() || '');

    if (!cleanUsername) {
      throw ApiError.validationError('GST Portal Username is required.');
    }
    if (!resolvedPassword) {
      throw ApiError.validationError('GST Portal Password is required.');
    }

    entry.busy = true;
    try {
      const { page, context } = entry;

      const userField = page.locator(SELECTORS.username).first();
      const passField = page.locator(SELECTORS.password).first();
      const captchaField = page.locator(SELECTORS.captchaInput).first();
      const loginBtn = page.locator(SELECTORS.loginBtn).first();

      await userField.waitFor({ state: 'visible', timeout: 10000 });
      await userField.fill(cleanUsername);

      await passField.waitFor({ state: 'visible', timeout: 8000 });
      await passField.fill(resolvedPassword);
      const curPass = await passField.inputValue().catch(() => '');
      if (!curPass) {
        await passField.pressSequentially(resolvedPassword, { delay: 25 }).catch(() => {});
      }

      await captchaField.waitFor({ state: 'visible', timeout: 8000 });
      await captchaField.fill(cleanCaptcha);

      await loginBtn.click();

      const loginOutcome = await Promise.race([
        page
          .waitForURL((url) => !url.href.includes('/login'), { timeout: 20000 })
          .then(() => ({ ok: true }))
          .catch(async () => {
            const errLocator = page.locator(SELECTORS.portalError).first();
            const msg = (await errLocator.isVisible().catch(() => false))
              ? (await errLocator.innerText().catch(() => '')).replace(/\s+/g, ' ').trim()
              : '';
            return { ok: false, portalMessage: msg };
          }),
        (async () => {
          const deadline = Date.now() + 18000;
          while (Date.now() < deadline) {
            await page.waitForTimeout(700);
            if (!page.url().includes('/login')) {
              return { ok: true };
            }
            const errLocator = page.locator(SELECTORS.portalError).first();
            if (await errLocator.isVisible().catch(() => false)) {
              const errText = (await errLocator.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
              if (errText) {
                return { ok: false, portalMessage: errText };
              }
            }
          }
          return { ok: false, portalMessage: '' };
        })()
      ]);

      if (!loginOutcome?.ok || page.url().includes('/login')) {
        const failureMsg =
          loginOutcome?.portalMessage ||
          'GST Portal rejected login. Please check your Username, Password, and CAPTCHA and try again.';

        let refreshedCaptcha = null;
        if (page.url().includes('/login')) {
          refreshedCaptcha = await waitAndCaptureCaptcha(page, 6000).catch(async () =>
            loadLoginPageAndCaptcha(page, cleanUsername).catch(() => null)
          );
        }
        scheduleExpiry(entry);

        const err = ApiError.validationError(failureMsg);
        err.errorCd = /captcha/i.test(failureMsg) ? 'PORTAL_CAPTCHA_INVALID' : 'PORTAL_AUTH_FAILED';
        err.details = {
          loginSessionId: entry.loginSessionId,
          captchaImageBase64: refreshedCaptcha,
          expiresAt: new Date(entry.expiresAt).toISOString()
        };
        throw err;
      }

      await page.waitForLoadState('domcontentloaded').catch(() => {});
      if (typeof page.waitForLoadState === 'function') {
        await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});
      }
      await page.waitForTimeout(400);

      if (String(page.url() || '').includes('/error/accessdenied')) {
        throw ApiError.validationError(
          'GST Portal returned Access Denied immediately after login. Please retry with a fresh CAPTCHA.'
        );
      }

      const rawCookies = await context.cookies().catch(() => []);
      const normalizedCookies = Gstr3bOffsetBot.normalizeCookies(rawCookies, '.gst.gov.in');

      if (!normalizedCookies.length) {
        throw ApiError.providerError(
          'GST Portal login completed, but no gst.gov.in session cookies were captured.',
          502
        );
      }

      let storageEnc = ws.gstPortalSession?.storageEnc || null;
      if (typeof page.evaluate === 'function') {
        const snapshot = await page
          .evaluate(() => {
            const readStore = (store) => {
              const out = {};
              for (let i = 0; i < store.length; i += 1) {
                const k = store.key(i);
                if (k !== null) out[k] = store.getItem(k);
              }
              return out;
            };
            return {
              localStorage: readStore(window.localStorage),
              sessionStorage: readStore(window.sessionStorage)
            };
          })
          .catch(() => null);
        if (snapshot) {
          try {
            const { encrypt } = require('../../utils/crypto');
            storageEnc = encrypt(JSON.stringify(snapshot));
          } catch {
            // Non-critical if encryption key missing in test env
          }
        }
      }

      ws.gstPortalSession = {
        ...(ws.gstPortalSession || {}),
        username: cleanUsername,
        cookies: normalizedCookies,
        ...(storageEnc ? { storageEnc } : {})
      };

      if (saveCredentials && password) {
        ws.setPortalCredentials(cleanUsername, password);
      }

      await ws.save();

      const syncedAt = new Date().toISOString();
      logger.info('Interactive GST portal CAPTCHA login succeeded; cookies persisted', {
        workspaceId: String(ws._id),
        gstin: ws.gstin,
        cookieCount: normalizedCookies.length,
        savedCredentials: Boolean(saveCredentials && password)
      });

      if (!customLauncher) {
        // Detach from login-modal session map and transfer live authenticated browser into warm pool
        activeSessions.delete(entry.loginSessionId);
        if (entry.expiryTimer) {
          clearTimeout(entry.expiryTimer);
          entry.expiryTimer = null;
        }
        const pooled = await PortalBrowserPool.storeWarmSession({
          workspaceId: entry.workspaceId,
          ownerKey: entry.ownerKey,
          gstin: entry.gstin,
          username: cleanUsername,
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
        await cleanupSession(entry.loginSessionId);
      }

      return {
        success: true,
        cookieCount: normalizedCookies.length,
        username: cleanUsername,
        hasPortalPassword: Boolean(ws.gstPortalCredentials?.passwordEnc),
        syncedAt,
        message: `Connected to GST Portal (${normalizedCookies.length} session cookies saved).`
      };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      logger.error('Portal login submission failed unexpectedly', {
        workspaceId: String(workspaceId),
        error: err.message
      });
      throw ApiError.providerError(`GST Portal login failed: ${err.message}`, 502);
    } finally {
      entry.busy = false;
    }
  }

  static async cancelLoginSession({ loginSessionId, workspaceId, userId = null, sessionId = null }) {
    if (!loginSessionId) return { closed: false };
    const entry = activeSessions.get(String(loginSessionId).trim());
    if (!entry) return { closed: false };

    const ownerKey = buildOwnerKey(workspaceId, userId, sessionId);
    if (String(entry.workspaceId) !== String(workspaceId) || entry.ownerKey !== ownerKey) {
      throw ApiError.forbidden('You are not authorized to close this portal login session.');
    }

    await cleanupSession(entry.loginSessionId);
    return { closed: true };
  }

  static async shutdownAll() {
    await clearStandby();
    const ids = Array.from(activeSessions.keys());
    await Promise.all(ids.map((id) => cleanupSession(id)));
    await PortalBrowserPool.shutdownAll();
  }
}

PortalAuthSessionService._test = {
  activeSessions,
  setCustomLauncher: (launcher) => {
    customLauncher = launcher;
  },
  reset: async () => {
    customLauncher = null;
    await PortalAuthSessionService.shutdownAll();
  }
};

module.exports = PortalAuthSessionService;
