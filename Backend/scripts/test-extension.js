'use strict';

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.DATA_ENCRYPTION_KEY = process.env.DATA_ENCRYPTION_KEY || '01234567890123456789012345678901';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const extDir = path.resolve(__dirname, '../../Extension');
const urlUtils = require(path.join(extDir, 'url-utils.js'));

async function runTests() {
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      console.log(`  PASS: ${name}`);
      passed += 1;
    } catch (err) {
      console.error(`  FAIL: ${name} -> ${err.message}`);
      failed += 1;
    }
  }

  console.log('\n--- Chrome Extension Production Config & Permission Tests ---\n');

  await test('normalizeApiBase defaults cleanly for empty inputs & preserves localhost dev', () => {
    assert.strictEqual(urlUtils.normalizeApiBase(''), 'http://localhost:4000/api');
    assert.strictEqual(urlUtils.normalizeApiBase(null), 'http://localhost:4000/api');
    assert.strictEqual(urlUtils.normalizeApiBase('http://localhost:4000'), 'http://localhost:4000/api');
    assert.strictEqual(urlUtils.normalizeApiBase('http://localhost:4000/api/'), 'http://localhost:4000/api');
    assert.strictEqual(urlUtils.normalizeApiBase('http://127.0.0.1:4000/api'), 'http://127.0.0.1:4000/api');
    assert.strictEqual(urlUtils.normalizeApiBase('http://[::1]:4000'), 'http://[::1]:4000/api');
  });

  await test('normalizeApiBase normalizes HTTPS URLs and rejects insecure/malformed URLs', () => {
    assert.strictEqual(urlUtils.normalizeApiBase('https://app.candidtax.in'), 'https://app.candidtax.in/api');
    assert.strictEqual(urlUtils.normalizeApiBase('https://api.candidtax.in/api/?x=1#y'), 'https://api.candidtax.in/api');
    assert.strictEqual(urlUtils.normalizeApiBase('https://firm.example.com/v2/'), 'https://firm.example.com/v2/api');

    assert.throws(() => urlUtils.normalizeApiBase('http://api.candidtax.in/api'), /https:\/\//i);
    assert.throws(() => urlUtils.normalizeApiBase('javascript:alert(1)'), /Unsupported URL protocol/i);
    assert.throws(() => urlUtils.normalizeApiBase('https://user:pass@api.candidtax.in/api'), /username or password/i);
    assert.throws(() => urlUtils.normalizeApiBase('not-a-valid-url'), /Enter a valid Backend URL/i);
  });

  await test('getOriginPermissionCandidates returns exact origin pattern with port fallback', () => {
    assert.deepStrictEqual(
      urlUtils.getOriginPermissionCandidates('https://api.candidtax.in/api'),
      ['https://api.candidtax.in/*']
    );
    assert.deepStrictEqual(
      urlUtils.getOriginPermissionCandidates('http://localhost:4000/api'),
      ['http://localhost:4000/*', 'http://localhost/*']
    );
  });

  await test('suggestApiBaseFromTabUrl auto-detects HTTPS CandidTax tabs and ignores GST portal & local tabs', () => {
    assert.strictEqual(
      urlUtils.suggestApiBaseFromTabUrl('https://app.candidtax.in/notices', 'Dashboard'),
      'https://app.candidtax.in/api'
    );
    assert.strictEqual(
      urlUtils.suggestApiBaseFromTabUrl('https://portal.myfirm.in/login', 'CandidTax — GST Billing'),
      'https://portal.myfirm.in/api'
    );
    assert.strictEqual(
      urlUtils.suggestApiBaseFromTabUrl('https://services.gst.gov.in/services/login', 'CandidTax'),
      null
    );
    assert.strictEqual(
      urlUtils.suggestApiBaseFromTabUrl('https://www.google.com/search?q=gst', 'Google'),
      null
    );
    assert.strictEqual(
      urlUtils.suggestApiBaseFromTabUrl('http://localhost:5173/notices', 'CandidTax'),
      null
    );
  });

  await test('manifest.json and popup.html declare cookies + optional host permissions & shared url-utils ordering', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
    assert.strictEqual(manifest.manifest_version, 3);
    assert(manifest.permissions.includes('storage'));
    assert(manifest.permissions.includes('activeTab'));
    assert(manifest.permissions.includes('cookies'));
    assert(manifest.optional_host_permissions.includes('https://*/*'));
    assert(manifest.optional_host_permissions.includes('http://*/*'));
    assert.strictEqual(manifest.background.service_worker, 'background.js');

    const popupHtml = fs.readFileSync(path.join(extDir, 'popup.html'), 'utf8');
    const urlUtilsPos = popupHtml.indexOf('<script src="url-utils.js"></script>');
    const popupJsPos = popupHtml.indexOf('<script src="popup.js"></script>');
    assert(urlUtilsPos !== -1 && popupJsPos !== -1 && urlUtilsPos < popupJsPos);
    assert(popupHtml.includes('id="sync-gst-cookies-btn"'), 'popup.html should render GST Portal cookie sync button');
  });

  await test('background.js handles storage recovery, missing permission guard, and fetch timeout cleanly', async () => {
    const store = {
      candidtax_ext_state: {
        apiBaseUrl: 'http://insecure.invalid.example/api',
        hasCustomApiBase: false
      }
    };
    let grantedPatterns = new Set();

    global.chrome = {
      storage: {
        local: {
          async get(key) {
            return { [key]: store[key] };
          },
          async set(obj) {
            Object.assign(store, obj);
          }
        }
      },
      permissions: {
        async contains({ origins }) {
          return origins.some((o) => grantedPatterns.has(o));
        }
      }
    };

    const originalFetch = global.fetch;
    try {
      const bg = require(path.join(extDir, 'background.js'));

      const recovered = await bg.loadState();
      assert.strictEqual(recovered.apiBaseUrl, 'http://localhost:4000/api');

      const resetUpdate = bg.buildApiUrlUpdate('', recovered);
      assert.strictEqual(resetUpdate.apiBaseUrl, 'http://localhost:4000/api');
      assert.strictEqual(resetUpdate.hasCustomApiBase, false);

      const prodUpdate = bg.buildApiUrlUpdate('https://api.candidtax.in/', recovered);
      assert.strictEqual(prodUpdate.apiBaseUrl, 'https://api.candidtax.in/api');
      assert.strictEqual(prodUpdate.hasCustomApiBase, true);

      await assert.rejects(
        () =>
          bg.apiRequest(
            '/notices/department',
            { method: 'GET' },
            { apiBaseUrl: 'https://api.candidtax.in/api', token: 'tok', activeWorkspaceId: 'ws1' }
          ),
        /Site access is not granted for https:\/\/api\.candidtax\.in/i
      );

      grantedPatterns.add('https://api.candidtax.in/*');
      global.fetch = async (_url, { signal }) => {
        assert(signal, 'AbortSignal should be wired into fetch');
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        throw err;
      };

      await assert.rejects(
        () =>
          bg.apiRequest(
            '/notices/department',
            { method: 'GET', timeoutMs: 2500 },
            { apiBaseUrl: 'https://api.candidtax.in/api', token: 'tok', activeWorkspaceId: 'ws1' }
          ),
        /timed out/i
      );

      // Test captureAndSyncGstCookies filters non-gst.gov.in cookies and posts to /auth/extension-portal-cookies
      store.candidtax_ext_state = {
        apiBaseUrl: 'https://api.candidtax.in/api',
        hasCustomApiBase: true,
        token: 'ext_jwt',
        activeWorkspaceId: 'ws_1',
        workspaces: [{ id: 'ws_1', name: 'Test Co', gstin: '06AHYPC8543R1ZC' }]
      };
      let capturedPost = null;
      global.chrome.cookies = {
        async getAll() {
          return [
            { name: 'AuthToken', value: 'gst_secret', domain: '.gst.gov.in', path: '/', httpOnly: true, secure: true },
            { name: 'evil', value: 'x', domain: 'notgst.example.com', path: '/' },
            { name: 'bad\n', value: 'x', domain: 'services.gst.gov.in', path: '/' }
          ];
        }
      };
      global.fetch = async (url, init) => {
        capturedPost = { url, body: JSON.parse(init.body), headers: init.headers };
        return {
          ok: true,
          status: 200,
          async json() {
            return { success: true, cookieCount: 1, syncedAt: '2026-12-01T19:00:00.000Z' };
          }
        };
      };

      const syncRes = await bg.captureAndSyncGstCookies();
      assert.strictEqual(syncRes.syncedCount, 1);
      assert.strictEqual(capturedPost.url, 'https://api.candidtax.in/api/auth/extension-portal-cookies');
      assert.strictEqual(capturedPost.body.cookies.length, 1);
      assert.strictEqual(capturedPost.body.cookies[0].name, 'AuthToken');
      assert.strictEqual(capturedPost.body.cookies[0].httpOnly, true);

      // Missing gst.gov.in cookies should fail cleanly
      global.chrome.cookies = { async getAll() { return []; } };
      await assert.rejects(() => bg.captureAndSyncGstCookies(), /No active gst\.gov\.in session cookies found/i);
    } finally {
      global.fetch = originalFetch;
      delete global.chrome;
    }
  });

  await test('userAuthController.syncExtensionPortalCookies rejects non-gst cookies and stores sanitized cookies', async () => {
    const Workspace = require('../src/models/Workspace');
    const AuditLog = require('../src/models/AuditLog');
    const userAuthController = require('../src/controllers/userAuth.controller');

    const origFindById = Workspace.findById;
    const origUpdate = Workspace.findByIdAndUpdate;
    const origAudit = AuditLog.create;
    let updatedQuery = null;

    try {
      Workspace.findById = () => ({
        lean: async () => ({
          _id: '507f1f77bcf86cd799439011',
          gstin: '06AHYPC8543R1ZC',
          gstPortalSession: {}
        })
      });
      Workspace.findByIdAndUpdate = async (_id, upd) => {
        updatedQuery = upd;
        return {};
      };
      AuditLog.create = async () => ({});

      // Reject when only non-gst domains sent
      let errCaught = null;
      await userAuthController.syncExtensionPortalCookies(
        {
          workspaceId: '507f1f77bcf86cd799439011',
          body: {
            cookies: [{ name: 'SID', value: 'abc', domain: 'evil.example.com', path: '/' }]
          }
        },
        {},
        (err) => { errCaught = err; }
      );
      assert(errCaught && errCaught.statusCode === 400);

      // Accept valid gst.gov.in cookie and store with dotted $set
      let resBody = null;
      await userAuthController.syncExtensionPortalCookies(
        {
          workspaceId: '507f1f77bcf86cd799439011',
          body: {
            portalUsername: 'GST_USER_1',
            cookies: [
              { name: 'JSESSIONID', value: 'xyz', domain: 'services.gst.gov.in', path: '/', httpOnly: true },
              { name: 'IgnoreMe', value: '123', domain: 'other.com', path: '/' }
            ]
          }
        },
        { status: () => ({ json: (b) => { resBody = b; } }) },
        (err) => { if (err) throw err; }
      );
      assert.strictEqual(resBody.success, true);
      assert(resBody.cookieCount >= 1);
      assert(Array.isArray(updatedQuery?.$set?.['gstPortalSession.cookies']));
      assert(updatedQuery.$set['gstPortalSession.cookies'].every((c) => c.domain.endsWith('gst.gov.in')));
      assert.strictEqual(updatedQuery.$set['gstPortalSession.username'], 'GST_USER_1');
    } finally {
      Workspace.findById = origFindById;
      Workspace.findByIdAndUpdate = origUpdate;
      AuditLog.create = origAudit;
    }
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});

