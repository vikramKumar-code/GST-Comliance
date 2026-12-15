'use strict';

/**
 * Shared Warm Playwright Browser Pool for Authenticated GST Portal Sessions
 *
 * Keeps a recently-authenticated services.gst.gov.in browser/context/page alive
 * briefly (idle TTL 25m) per (workspaceId, ownerKey) so subsequent actions such
 * as GSTR-3B portal filing reuse the live TLS, cookie, and sessionStorage state
 * at Genius-like speed without relaunching Chrome or triggering Access Denied from
 * missing SPA storage / duplicate cookies.
 */

const logger = require('../../utils/logger');

const DEFAULT_WARM_TTL_MS = 25 * 60 * 1000;
const MAX_POOL_SIZE = 10;

// Map<workspaceIdStr, PoolEntry>
const warmPool = new Map();
let sharedBrowser = null;
let sharedBrowserHeadless = null;
let sharedBrowserLaunchPromise = null;
let preferVisibleBrowser = false;

function isHeadlessServer() {
  return process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
}

function makePoolKey(workspaceId) {
  return String(workspaceId || '').trim();
}

async function closePoolEntry(entry) {
  if (!entry) return;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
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

function scheduleIdleEviction(key, entry, ttlMs = DEFAULT_WARM_TTL_MS) {
  if (entry.timer) clearTimeout(entry.timer);
  entry.expiresAt = Date.now() + ttlMs;
  entry.timer = setTimeout(() => {
    const current = warmPool.get(key);
    if (current === entry) {
      warmPool.delete(key);
      void closePoolEntry(entry);
    }
  }, ttlMs);
  if (typeof entry.timer.unref === 'function') {
    entry.timer.unref();
  }
}

class PortalBrowserPool {
  static isHeadlessServer() {
    return isHeadlessServer();
  }

  static isPreferVisible() {
    return preferVisibleBrowser;
  }

  static setPreferVisible(val) {
    preferVisibleBrowser = Boolean(val);
  }

  static async applyAntiDetect(context) {
    if (!context || typeof context.addInitScript !== 'function') return;
    await context
      .addInitScript(() => {
        try {
          Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        } catch {
          // Ignore non-configurable property edge case
        }
      })
      .catch(() => {});
  }

  static async getSharedBrowser(launchFn, { headless = true } = {}) {
    const wantHeadless = Boolean(headless);
    if (sharedBrowser && sharedBrowserHeadless !== wantHeadless) {
      await PortalBrowserPool.resetSharedBrowser();
    }

    if (sharedBrowser) {
      const connected =
        typeof sharedBrowser.isConnected === 'function' ? sharedBrowser.isConnected() : true;
      if (connected) return sharedBrowser;
      sharedBrowser = null;
      sharedBrowserHeadless = null;
    }

    if (!sharedBrowserLaunchPromise) {
      sharedBrowserLaunchPromise = (async () => {
        const b = await launchFn();
        if (b && typeof b.on === 'function') {
          b.on('disconnected', () => {
            if (sharedBrowser === b) {
              sharedBrowser = null;
              sharedBrowserHeadless = null;
            }
          });
        }
        sharedBrowser = b;
        sharedBrowserHeadless = wantHeadless;
        return b;
      })().finally(() => {
        sharedBrowserLaunchPromise = null;
      });
    }

    return sharedBrowserLaunchPromise;
  }

  static isSharedBrowser(browser) {
    return Boolean(browser && sharedBrowser && browser === sharedBrowser);
  }

  static async storeWarmSession({
    workspaceId,
    ownerKey,
    gstin = '',
    username = '',
    browser,
    context,
    page,
    ownsBrowser = null,
    ttlMs = DEFAULT_WARM_TTL_MS
  }) {
    const key = makePoolKey(workspaceId);
    if (!key || !browser || !context || !page) return false;

    const resolvedOwns =
      typeof ownsBrowser === 'boolean' ? ownsBrowser : !PortalBrowserPool.isSharedBrowser(browser);

    const existing = warmPool.get(key);
    if (existing) {
      warmPool.delete(key);
      await closePoolEntry(existing);
    }

    if (warmPool.size >= MAX_POOL_SIZE) {
      const oldestKey = warmPool.keys().next().value;
      if (oldestKey) {
        const oldest = warmPool.get(oldestKey);
        warmPool.delete(oldestKey);
        await closePoolEntry(oldest);
      }
    }

    const entry = {
      workspaceId: key,
      ownerKey: String(ownerKey || ''),
      gstin: String(gstin || ''),
      username: String(username || ''),
      browser,
      context,
      page,
      ownsBrowser: resolvedOwns,
      expiresAt: Date.now() + ttlMs,
      timer: null
    };

    if (typeof browser.on === 'function') {
      browser.on('disconnected', () => {
        if (warmPool.get(key) === entry) {
          warmPool.delete(key);
          if (entry.timer) clearTimeout(entry.timer);
        }
      });
    }

    scheduleIdleEviction(key, entry, ttlMs);
    warmPool.set(key, entry);
    logger.info('PortalBrowserPool stored warm authenticated GST portal session', {
      workspaceId: key
    });
    return true;
  }

  static async acquireWarmSession({ workspaceId, ownerKey }) {
    const key = makePoolKey(workspaceId);
    if (!key) return null;

    const entry = warmPool.get(key);
    if (!entry) return null;

    if (entry.ownerKey !== String(ownerKey || '')) {
      return null;
    }

    warmPool.delete(key);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }

    if (Date.now() > entry.expiresAt) {
      await closePoolEntry(entry);
      return null;
    }

    try {
      const isConnected =
        typeof entry.browser?.isConnected === 'function' ? entry.browser.isConnected() : true;
      const pages = typeof entry.context?.pages === 'function'
        ? entry.context.pages().filter((p) => !p.isClosed())
        : [];
      const activePage = (!entry.page?.isClosed?.() && entry.page) || pages[0] || null;
      if (!isConnected || !activePage) {
        await closePoolEntry(entry);
        return null;
      }

      return {
        browser: entry.browser,
        context: entry.context,
        page: activePage,
        ownsBrowser: entry.ownsBrowser,
        gstin: entry.gstin,
        username: entry.username
      };
    } catch {
      await closePoolEntry(entry);
      return null;
    }
  }

  static async invalidateWorkspace(workspaceId) {
    const key = makePoolKey(workspaceId);
    if (!key) return;
    const entry = warmPool.get(key);
    if (entry) {
      warmPool.delete(key);
      await closePoolEntry(entry);
    }
  }

  static async resetSharedBrowser() {
    if (sharedBrowser) {
      const b = sharedBrowser;
      sharedBrowser = null;
      sharedBrowserHeadless = null;
      await b.close().catch(() => {});
    }
  }

  static async shutdownAll() {
    const entries = Array.from(warmPool.entries());
    warmPool.clear();
    preferVisibleBrowser = false;
    await Promise.all(entries.map(([, entry]) => closePoolEntry(entry)));
    await PortalBrowserPool.resetSharedBrowser();
  }
}

PortalBrowserPool._test = {
  warmPool,
  reset: () => PortalBrowserPool.shutdownAll()
};

module.exports = PortalBrowserPool;

