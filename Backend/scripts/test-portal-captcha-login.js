'use strict';

process.env.NODE_ENV = 'test';
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Workspace = require('../src/models/Workspace');
const PortalAuthSessionService = require('../src/services/rpa/portalAuthSession.service');
const Gstr3bOffsetBot = require('../src/services/rpa/gstr3bOffsetBot');
const returnsController = require('../src/controllers/returns.controller');

function createMockLocator(state, selector) {
  return {
    first() {
      return this;
    },
    async waitFor() {},
    async click() {
      if (selector.includes('refresh')) {
        state.captchaBytes = Buffer.from('CAPTCHA_IMG_2');
      }
      if (selector.includes('LOGIN') || selector.includes('loginBtn')) {
        state.loginClicked = true;
        if (state.captcha === 'GOOD99') {
          state.url = 'https://services.gst.gov.in/services/auth/fowelcome';
          state.portalError = '';
        } else {
          state.url = 'https://services.gst.gov.in/services/login';
          state.portalError = 'Invalid Captcha. Please enter valid characters.';
          state.captchaBytes = Buffer.from('CAPTCHA_IMG_RETRY');
        }
      }
    },
    async fill(val) {
      if (selector.includes('username')) state.username = val;
      if (selector.includes('password')) state.password = val;
      if (selector.includes('captcha')) state.captcha = val;
    },
    async pressSequentially(val) {
      if (selector.includes('password')) state.password = val;
    },
    async inputValue() {
      if (selector.includes('username')) return state.username || '';
      if (selector.includes('password')) return state.password || '';
      return '';
    },
    async isVisible() {
      if (selector.includes('err')) return Boolean(state.portalError);
      return true;
    },
    async innerText() {
      return state.portalError || '';
    },
    async screenshot() {
      return state.captchaBytes;
    }
  };
}

function createFakePlaywright(sharedTracker) {
  return {
    chromium: {
      async launch() {
        const state = {
          url: 'https://services.gst.gov.in/services/login',
          captchaBytes: Buffer.from('CAPTCHA_IMG_1'),
          username: '',
          password: '',
          captcha: '',
          portalError: '',
          closed: false
        };
        sharedTracker.states.push(state);

        const page = {
          setDefaultTimeout() {},
          url: () => state.url,
          locator: (selector) => createMockLocator(state, selector),
          async goto(url) {
            state.url = url;
          },
          async waitForFunction() {},
          async waitForTimeout() {},
          async waitForLoadState() {},
          async waitForURL(pred) {
            if (pred({ href: state.url })) return true;
            throw new Error('Still on login URL');
          }
        };

        const context = {
          async newPage() {
            return page;
          },
          async cookies() {
            return [
              { name: 'AuthToken', value: 'gst_live_cookie_1', domain: 'services.gst.gov.in', path: '/' }
            ];
          },
          async close() {
            state.contextClosed = true;
          }
        };

        return {
          async newContext() {
            return context;
          },
          async close() {
            state.closed = true;
          }
        };
      }
    }
  };
}

async function main() {
  console.log('\n--- Running In-App Portal Login + CAPTCHA Session Tests ---');

  const wsId = new mongoose.Types.ObjectId();
  const otherWsId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const otherUserId = new mongoose.Types.ObjectId();

  const fakeWorkspace = {
    _id: wsId,
    gstin: '06AMIPK7866Q1Z3',
    gstPortalCredentials: { username: 'kaushik_gst', passwordEnc: null },
    gstPortalSession: { username: null, cookies: [] },
    getPortalPassword: () => fakeWorkspace._plainPassword || null,
    setPortalCredentials(u, p) {
      fakeWorkspace.gstPortalCredentials = { username: u, passwordEnc: `ENC(${p})` };
      fakeWorkspace._plainPassword = p;
    },
    async save() {
      fakeWorkspace.saveCount += 1;
      return fakeWorkspace;
    },
    saveCount: 0
  };

  const origFindById = Workspace.findById;
  const origExecRpa = Gstr3bOffsetBot.executeZeroTaxOffset;
  const origIsAvail = Gstr3bOffsetBot.isAvailable;
  const tracker = { states: [] };

  try {
    Workspace.findById = async (id) => (String(id) === String(wsId) ? fakeWorkspace : null);
    PortalAuthSessionService._test.setCustomLauncher(createFakePlaywright(tracker));

    // 1. Start CAPTCHA session
    const started = await PortalAuthSessionService.startLoginSession({
      workspaceId: wsId,
      userId,
      gstin: fakeWorkspace.gstin
    });
    assert.ok(started.loginSessionId);
    assert.ok(started.captchaImageBase64.startsWith('data:image/png;base64,'));
    assert.equal(started.username, 'kaushik_gst');
    console.log('  ✓ 1. startLoginSession loads CAPTCHA image and returns bounded loginSessionId');

    // 2. Ownership enforcement
    await assert.rejects(
      () =>
        PortalAuthSessionService.refreshCaptcha({
          loginSessionId: started.loginSessionId,
          workspaceId: otherWsId,
          userId
        }),
      (err) => err.statusCode === 403
    );
    await assert.rejects(
      () =>
        PortalAuthSessionService.submitLogin({
          loginSessionId: started.loginSessionId,
          workspaceId: wsId,
          userId: otherUserId,
          username: 'kaushik_gst',
          password: 'secret',
          captcha: 'GOOD99'
        }),
      (err) => err.statusCode === 403
    );
    console.log('  ✓ 2. Cross-workspace and cross-user session hijack attempts rejected with 403');

    // 3. Refresh CAPTCHA
    const refreshed = await PortalAuthSessionService.refreshCaptcha({
      loginSessionId: started.loginSessionId,
      workspaceId: wsId,
      userId
    });
    assert.notEqual(refreshed.captchaImageBase64, started.captchaImageBase64);
    console.log('  ✓ 3. refreshCaptcha returns updated CAPTCHA image');

    // 4. Invalid CAPTCHA keeps session alive with fresh CAPTCHA
    await assert.rejects(
      () =>
        PortalAuthSessionService.submitLogin({
          loginSessionId: started.loginSessionId,
          workspaceId: wsId,
          userId,
          username: 'kaushik_gst',
          password: 'myPortalPassword123',
          captcha: 'BAD11'
        }),
      (err) =>
        err.statusCode === 400 &&
        err.errorCd === 'PORTAL_CAPTCHA_INVALID' &&
        Boolean(err.details?.captchaImageBase64) &&
        err.details?.loginSessionId === started.loginSessionId
    );
    console.log('  ✓ 4. Invalid CAPTCHA surfaces PORTAL_CAPTCHA_INVALID and refreshed CAPTCHA for retry');

    // 5. Valid CAPTCHA persists cookies + optional encrypted credentials and closes browser
    const completed = await PortalAuthSessionService.submitLogin({
      loginSessionId: started.loginSessionId,
      workspaceId: wsId,
      userId,
      username: 'kaushik_gst',
      password: 'myPortalPassword123',
      captcha: 'GOOD99',
      saveCredentials: true
    });
    assert.equal(completed.success, true);
    assert.ok(completed.cookieCount >= 1);
    assert.ok(fakeWorkspace.gstPortalSession.cookies.length >= 1);
    assert.equal(fakeWorkspace.gstPortalCredentials.passwordEnc, 'ENC(myPortalPassword123)');
    assert.equal(tracker.states[0].closed, true);
    assert.equal(PortalAuthSessionService._test.activeSessions.size, 0);
    console.log('  ✓ 5. Successful login saves portal cookies, encrypts credentials, and closes Playwright session');

    // 6. LG9053 zero-liability ITC CAPTCHA_REQUIRED includes portalAuthRequired details
    Gstr3bOffsetBot.isAvailable = () => true;
    Gstr3bOffsetBot.executeZeroTaxOffset = async () => {
      const err = new Error('Headless automation cannot solve CAPTCHA.');
      err.code = 'CAPTCHA_REQUIRED';
      throw err;
    };
    await assert.rejects(
      () =>
        returnsController._test.dispatchOffsetWithRetry(
          {
            offsetGstr3b: async () => {
              const err = new Error('Cash validation failed.');
              err.errorCd = 'LG9053';
              throw err;
            }
          },
          {
            workspaceId: wsId,
            gstin: fakeWorkspace.gstin,
            period: '112026',
            username: 'kaushik_gst',
            gstToken: 'TOK',
            portalCookies: [{ name: 'AuthToken', value: 'expired' }]
          },
          {
            summary: {
              outwardTax: 0,
              rcmLiability: 0,
              totalInterest: 0,
              totalLateFee: 0,
              netCashPayable: 0,
              eligibleItc: 2500
            },
            offsetPayload: {
              pdcash: [{ liab_ldg_id: 0, trans_typ: 30002, ipd: 0, cpd: 0, spd: 0, cspd: 0 }],
              pditc: { liab_ldg_id: 0, trans_typ: 30002, i_pdi: 0, c_pdc: 0, s_pds: 0 },
              nettaxpay: []
            }
          },
          null
        ),
      (err) =>
        err.errorCd === 'LG9053' &&
        err.details?.portalAuthRequired === true &&
        err.details?.reason === 'CAPTCHA_REQUIRED'
    );
    console.log('  ✓ 6. LG9053 zero-liability CAPTCHA_REQUIRED emits portalAuthRequired details for UI modal');

    // 7. Standby warmup caches ready login page and startLoginSession reuses it cleanly
    const countBeforeStandby = tracker.states.length;
    const warmRes = await PortalAuthSessionService.prewarmLoginStandby();
    assert.equal(warmRes.warmed, true);
    assert.equal(tracker.states.length, countBeforeStandby + 1);
    const warmStart = await PortalAuthSessionService.startLoginSession({
      workspaceId: wsId,
      userId,
      gstin: fakeWorkspace.gstin
    });
    assert.ok(warmStart.loginSessionId);
    assert.equal(tracker.states.length, countBeforeStandby + 1);
    await PortalAuthSessionService.cancelLoginSession({
      loginSessionId: warmStart.loginSessionId,
      workspaceId: wsId,
      userId
    });
    console.log('  ✓ 7. prewarmLoginStandby reuses preloaded /services/login context without extra browser launch');

    console.log('\n🎉 ALL IN-APP PORTAL LOGIN + CAPTCHA TESTS PASSED!\n');
  } finally {
    Workspace.findById = origFindById;
    Gstr3bOffsetBot.executeZeroTaxOffset = origExecRpa;
    Gstr3bOffsetBot.isAvailable = origIsAvail;
    await PortalAuthSessionService._test.reset();
  }
}

main().catch((err) => {
  console.error('Portal login CAPTCHA test failed:', err);
  process.exit(1);
});

