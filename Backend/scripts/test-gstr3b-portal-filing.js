'use strict';

process.env.NODE_ENV = 'test';
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Workspace = require('../src/models/Workspace');
const Filing = require('../src/models/Filing');
const AuditLog = require('../src/models/AuditLog');
const Gstr3bService = require('../src/services/gstr3b.service');
const ReturnService = require('../src/services/return.service');
const Gstr3bOffsetBot = require('../src/services/rpa/gstr3bOffsetBot');
const PortalBrowserPool = require('../src/services/rpa/portalBrowserPool');
const Gstr3bPortalFilingService = require('../src/services/rpa/gstr3bPortalFiling.service');

function createPortalFlowPlaywright(tracker, scenario = {}) {
  return {
    chromium: {
      async launch() {
        const state = {
          stage: scenario.initialStage || 'DASHBOARD', // DASHBOARD | RETURN_SEARCH | GSTR3B_CARD | NIL_PROMPT | FORM | TABLE61 | CONFIRM_YES | OK_MODAL | FILE_SCREEN | OTP_MODAL | FILED_SCREEN | LOGIN | ACCESS_DENIED
          url:
            scenario.initialStage === 'LOGIN'
              ? 'https://services.gst.gov.in/services/login'
              : scenario.initialStage === 'ACCESS_DENIED'
              ? 'https://services.gst.gov.in/services/error/accessdenied'
              : 'https://services.gst.gov.in/services/auth/dashboard',
          selectedSignatory: '',
          declarationChecked: false,
          otpEntered: '',
          portalError: '',
          arn: scenario.arn || 'AA0611260198765',
          cashShortfall: Boolean(scenario.cashShortfall),
          closed: false,
          contextClosed: false
        };
        tracker.states.push(state);

        const makeLocator = (selector) => ({
          first() {
            return this;
          },
          locator(childSelector) {
            return makeLocator(`${selector} >> ${childSelector}`);
          },
          async waitFor() {
            const vis = await this.isVisible();
            if (!vis) throw new Error(`Locator not visible: ${selector}`);
          },
          async isVisible() {
            if (selector.includes('username') || selector.includes('user_pass')) {
              return state.stage === 'LOGIN';
            }
            if (selector.includes('err')) {
              return Boolean(state.portalError);
            }
            if (selector.includes('FILE RETURNS') || selector.includes('RETURN DASHBOARD')) {
              return state.stage === 'DASHBOARD';
            }
            if (selector.includes('button#search') || selector.includes('fin_year') || selector.includes('select#mon')) {
              return state.stage === 'RETURN_SEARCH';
            }
            if (selector.includes('data-rpa-gstr3b-prepare')) {
              return state.stage === 'GSTR3B_CARD';
            }
            if (selector.includes('radio') || selector.includes('NEXT')) {
              return state.stage === 'NIL_PROMPT';
            }
            if (selector.includes('SAVE GSTR3B') || selector.includes('PROCEED TO PAYMENT')) {
              return state.stage === 'FORM';
            }
            if (selector.includes('POST CREDIT TO LEDGER')) {
              return state.stage === 'TABLE61';
            }
            if (selector.includes('YES')) {
              return state.stage === 'CONFIRM_YES';
            }
            if (selector.includes('modal-dialog') && selector.includes('OK')) {
              return state.stage === 'OK_MODAL';
            }
            if (selector.includes('PROCEED TO FILE')) {
              return state.stage === 'READY_PROCEED_TO_FILE';
            }
            if (selector.includes('FILE GSTR-3B WITH EVC') || selector.includes('signatory') || selector.includes('checkbox')) {
              return state.stage === 'FILE_SCREEN';
            }
            if (selector.includes('input#otp') || selector.includes('VERIFY')) {
              return state.stage === 'OTP_MODAL';
            }
            return false;
          },
          async isEnabled() {
            return true;
          },
          async scrollIntoViewIfNeeded() {},
          async selectOption({ value }) {
            if (selector.includes('signatory') && value) {
              state.selectedSignatory = value;
            }
          },
          async check() {
            if (selector.includes('checkbox')) {
              state.declarationChecked = true;
            }
            if (selector.includes('radio') && selector.includes('value="Y"')) {
              state.nilChosen = 'Y';
            } else if (selector.includes('radio') && selector.includes('value="N"')) {
              state.nilChosen = 'N';
            }
          },
          async fill(val) {
            if (selector.includes('otp')) {
              state.otpEntered = val;
            }
          },
          async click() {
            if (selector.includes('FILE RETURNS')) {
              state.stage = 'RETURN_SEARCH';
              return;
            }
            if (selector.includes('button#search')) {
              state.stage = 'GSTR3B_CARD';
              return;
            }
            if (selector.includes('data-rpa-gstr3b-prepare')) {
              state.stage = 'NIL_PROMPT';
              return;
            }
            if (selector.includes('NEXT')) {
              state.stage = state.nilChosen === 'Y' ? 'READY_PROCEED_TO_FILE' : 'FORM';
              return;
            }
            if (selector.includes('SAVE GSTR3B')) {
              // Stay on FORM so next tick triggers PROCEED TO PAYMENT
              return;
            }
            if (selector.includes('PROCEED TO PAYMENT')) {
              state.stage = 'TABLE61';
              return;
            }
            if (selector.includes('POST CREDIT TO LEDGER')) {
              if (state.cashShortfall) {
                state.stage = 'OK_MODAL';
              } else {
                state.stage = 'CONFIRM_YES';
              }
              return;
            }
            if (selector.includes('YES')) {
              state.stage = 'OK_MODAL';
              return;
            }
            if (selector.includes('OK')) {
              state.stage = 'READY_PROCEED_TO_FILE';
              return;
            }
            if (selector.includes('PROCEED TO FILE')) {
              state.stage = 'FILE_SCREEN';
              return;
            }
            if (selector.includes('FILE GSTR-3B WITH EVC')) {
              state.portalError = '';
              state.stage = 'OTP_MODAL';
              return;
            }
            if (selector.includes('VERIFY')) {
              if (state.otpEntered === (scenario.validOtp || 'EVC999')) {
                state.portalError = '';
                state.stage = 'FILED_SCREEN';
              } else {
                state.portalError = 'Invalid OTP entered. Please enter valid EVC OTP.';
              }
            }
          },
          async innerText() {
            if (selector === 'body') {
              if (state.stage === 'FILED_SCREEN') {
                return `Filing Successful! Your Return GSTR-3B has been filed successfully. ARN: ${state.arn}`;
              }
              return `Portal Screen: ${state.stage}`;
            }
            if (selector.includes('modal-dialog')) {
              if (state.cashShortfall) {
                return 'Insufficient Cash Balance in Electronic Cash Ledger. Deposit cash via PMT-06 challan.';
              }
              return 'Offset Successful. Your return liability has been offset successfully.';
            }
            return state.portalError || '';
          },
          async evaluate() {
            if (selector.includes('signatory')) {
              return [
                { value: 'PAN1234', label: 'MAHESH KUMAR SHARMA (Prop)' },
                { value: 'PAN5678', label: 'RAJESH SHARMA (Auth Sig)' }
              ];
            }
            return null;
          }
        });

        const page = {
          setDefaultTimeout() {},
          isClosed: () => state.closed,
          url: () => state.url,
          locator: (selector) => makeLocator(selector),
          async goto(url) {
            if (!['LOGIN', 'ACCESS_DENIED'].includes(scenario.initialStage)) {
              state.url = url;
            }
          },
          async waitForTimeout() {},
          async bringToFront() {},
          async close() {},
          async evaluate(fn) {
            const fnStr = String(fn);
            if (fnStr.includes('STATUS')) {
              return Boolean(scenario.portalAlreadyFiled);
            }
            return false;
          }
        };

        const context = {
          pages: () => [page],
          async addCookies() {},
          async newPage() {
            return page;
          },
          async cookies() {
            return [
              { name: 'AuthToken', value: 'fresh_gst_token', domain: '.gst.gov.in', path: '/' }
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
  console.log('\n--- Running GSTR-3B In-App Portal Filing Service Tests ---');

  const wsId = new mongoose.Types.ObjectId();
  const otherWsId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const otherUserId = new mongoose.Types.ObjectId();

  const origWsFindById = Workspace.findById;
  const origWsFindByIdAndUpdate = Workspace.findByIdAndUpdate;
  const origFilingFindOne = Filing.findOne;
  const origFilingUpdate = Filing.findOneAndUpdate;
  const origAuditCreate = AuditLog.create;
  const origPrepare = Gstr3bService.preparePayload;
  const origInvalidate = ReturnService.invalidateSummaryCache;
  const origMarkPrepare = Gstr3bOffsetBot._test.markGstr3bPrepareButton;

  const capturedFilings = [];
  const capturedAudits = [];
  let cacheInvalidated = 0;

  let currentWorkspace = null;
  let existingFiling = null;
  let mockMarkPrepareResult = true;

  try {
    Workspace.findById = async (id) => (String(id) === String(wsId) ? currentWorkspace : null);
    Workspace.findByIdAndUpdate = async () => currentWorkspace;
    Filing.findOne = () => ({
      lean: async () => existingFiling
    });
    Filing.findOneAndUpdate = async (_query, update) => {
      capturedFilings.push(update.$set);
      return update.$set;
    };
    AuditLog.create = async (doc) => {
      capturedAudits.push(doc);
      return doc;
    };
    Gstr3bService.preparePayload = async () => ({
      summary: {
        outwardTaxable: 250000,
        totalTax: 45000,
        rcmLiability: 0,
        eligibleItc: 30000,
        netCashPayable: 15000
      }
    });
    ReturnService.invalidateSummaryCache = () => {
      cacheInvalidated += 1;
    };
    Gstr3bOffsetBot._test.markGstr3bPrepareButton = async () => mockMarkPrepareResult;

    // 1. extractArnFromText helper check
    assert.equal(
      Gstr3bPortalFilingService._test.extractArnFromText('Filed successfully. ARN: AA0611260198765'),
      'AA0611260198765'
    );
    assert.equal(Gstr3bPortalFilingService._test.extractArnFromText('No reference yet'), null);
    console.log('  OK 1. extractArnFromText accurately parses GSTN ARNs');

    // 2. Missing portal cookies fails closed with portalAuthRequired = true
    currentWorkspace = { _id: wsId, gstin: '06AMIPK7866Q1Z3', gstPortalSession: { cookies: [] } };
    await assert.rejects(
      () =>
        Gstr3bPortalFilingService.startFilingSession({
          workspaceId: wsId,
          userId,
          gstin: '06AMIPK7866Q1Z3',
          period: '112026',
          isNil: false
        }),
      (err) => err.statusCode === 400 && err.errorCd === 'PORTAL_CREDENTIALS_MISSING' && err.details?.portalAuthRequired === true
    );
    console.log('  OK 2. Missing cookies trigger PORTAL_CREDENTIALS_MISSING + portalAuthRequired=true');

    // 3. Expired session cookies redirected to /login trigger CAPTCHA_REQUIRED + portalAuthRequired=true
    currentWorkspace = {
      _id: wsId,
      gstin: '06AMIPK7866Q1Z3',
      gstPortalSession: { cookies: [{ name: 'AuthToken', value: 'expired', domain: '.gst.gov.in', path: '/' }] }
    };
    const expiredTracker = { states: [] };
    Gstr3bPortalFilingService._test.setCustomLauncher(
      createPortalFlowPlaywright(expiredTracker, { initialStage: 'LOGIN' })
    );
    await assert.rejects(
      () =>
        Gstr3bPortalFilingService.startFilingSession({
          workspaceId: wsId,
          userId,
          gstin: '06AMIPK7866Q1Z3',
          period: '112026',
          isNil: false
        }),
      (err) => err.statusCode === 400 && err.errorCd === 'CAPTCHA_REQUIRED' && err.details?.portalAuthRequired === true
    );
    assert.equal(expiredTracker.states[0].closed, true);
    console.log('  OK 3. Expired portal cookies fail closed with CAPTCHA_REQUIRED + browser cleanup');

    // 4. Local already-filed ARN returns 409 Conflict
    existingFiling = { status: 'Filed', arn: 'AA0611260000111' };
    await assert.rejects(
      () =>
        Gstr3bPortalFilingService.startFilingSession({
          workspaceId: wsId,
          userId,
          gstin: '06AMIPK7866Q1Z3',
          period: '112026'
        }),
      (err) => err.statusCode === 409 && /AA0611260000111/.test(err.message)
    );
    existingFiling = null;
    console.log('  OK 4. Already-filed GSTR-3B returns 409 Conflict');

    // 5. Full Regular E2E flow: Prepare -> Offset -> Signatory -> EVC OTP -> Invalid OTP -> Valid OTP -> Real ARN
    const regTracker = { states: [] };
    Gstr3bPortalFilingService._test.setCustomLauncher(
      createPortalFlowPlaywright(regTracker, { validOtp: 'EVC999', arn: 'AA0611260198765' })
    );
    const started = await Gstr3bPortalFilingService.startFilingSession({
      workspaceId: wsId,
      userId,
      gstin: '06AMIPK7866Q1Z3',
      period: '112026',
      isNil: false
    });
    assert.equal(started.stage, 'READY_TO_FILE');
    assert.equal(started.signatories.length, 2);
    assert.equal(started.localSummary.netCashPayable, 15000);
    assert.equal(regTracker.states[0].nilChosen, 'N');
    assert.equal(regTracker.states[0].declarationChecked, true);

    // Ownership guard check
    await assert.rejects(
      () =>
        Gstr3bPortalFilingService.requestEvcOtp({
          filingSessionId: started.filingSessionId,
          workspaceId: otherWsId,
          userId,
          signatoryValue: 'PAN1234'
        }),
      (err) => err.statusCode === 403
    );
    await assert.rejects(
      () =>
        Gstr3bPortalFilingService.requestEvcOtp({
          filingSessionId: started.filingSessionId,
          workspaceId: wsId,
          userId: otherUserId,
          signatoryValue: 'PAN1234'
        }),
      (err) => err.statusCode === 403
    );

    // Declaration required check
    await assert.rejects(
      () =>
        Gstr3bPortalFilingService.requestEvcOtp({
          filingSessionId: started.filingSessionId,
          workspaceId: wsId,
          userId,
          signatoryValue: 'PAN1234',
          declarationAccepted: false
        }),
      (err) => err.statusCode === 400
    );

    // Send EVC OTP
    const otpSent = await Gstr3bPortalFilingService.requestEvcOtp({
      filingSessionId: started.filingSessionId,
      workspaceId: wsId,
      userId,
      signatoryValue: 'PAN5678',
      declarationAccepted: true
    });
    assert.equal(otpSent.stage, 'OTP_SENT');
    assert.equal(regTracker.states[0].selectedSignatory, 'PAN5678');

    // Invalid OTP keeps session open
    await assert.rejects(
      () =>
        Gstr3bPortalFilingService.verifyEvcAndFile({
          filingSessionId: started.filingSessionId,
          workspaceId: wsId,
          userId,
          otp: 'BAD123'
        }),
      (err) => err.statusCode === 400 && err.errorCd === 'INVALID_OTP'
    );
    assert.equal(regTracker.states[0].closed, false);

    // Valid OTP extracts real ARN, persists Filing & AuditLog, cleans up browser
    const filed = await Gstr3bPortalFilingService.verifyEvcAndFile({
      filingSessionId: started.filingSessionId,
      workspaceId: wsId,
      userId,
      otp: 'EVC999'
    });
    assert.equal(filed.success, true);
    assert.equal(filed.arn, 'AA0611260198765');
    assert.equal(filed.mode, 'PORTAL_EVC_RPA');
    assert.equal(filed.signatory, 'RAJESH SHARMA (Auth Sig)');
    assert.ok(filed.filedAtIso);
    assert.equal(filed.summary.netCashPayable, 15000);
    assert.equal(filed.localRecordSaved, true);
    assert.equal(capturedFilings.length, 1);
    assert.equal(capturedFilings[0].status, 'Filed');
    assert.equal(capturedFilings[0].arn, 'AA0611260198765');
    assert.equal(capturedFilings[0].declarationAccepted, true);
    assert.equal(capturedFilings[0].mode, 'EVC');
    assert.equal(capturedFilings[0].provider, 'GST_PORTAL_RPA');
    assert.equal(capturedAudits[0].action, 'GSTR3B_FILE_EVC');
    assert.equal(cacheInvalidated, 1);
    assert.equal(regTracker.states[0].closed, true);
    assert.equal(Gstr3bPortalFilingService._test.activeSessions.size, 0);
    console.log('  OK 5. Full Regular E2E flow passed with ownership guard, OTP retry & real ARN persistence');

    // 6. Full Nil Return flow (Nil=Yes skips payment/offset -> File Screen -> EVC -> ARN)
    const nilTracker = { states: [] };
    Gstr3bPortalFilingService._test.setCustomLauncher(
      createPortalFlowPlaywright(nilTracker, { validOtp: 'NIL777', arn: 'AA0611260999888' })
    );
    const nilStart = await Gstr3bPortalFilingService.startFilingSession({
      workspaceId: wsId,
      userId,
      gstin: '06AMIPK7866Q1Z3',
      period: '112026',
      isNil: true
    });
    assert.equal(nilStart.isNil, true);
    assert.equal(nilTracker.states[0].nilChosen, 'Y');
    await Gstr3bPortalFilingService.requestEvcOtp({
      filingSessionId: nilStart.filingSessionId,
      workspaceId: wsId,
      userId,
      signatoryValue: 'PAN1234',
      declarationAccepted: true
    });
    const nilFiled = await Gstr3bPortalFilingService.verifyEvcAndFile({
      filingSessionId: nilStart.filingSessionId,
      workspaceId: wsId,
      userId,
      otp: 'NIL777'
    });
    assert.equal(nilFiled.arn, 'AA0611260999888');
    assert.equal(capturedFilings[1].mode, 'NIL_EVC');
    assert.equal(capturedAudits[1].action, 'GSTR3B_NIL_FILE');
    console.log('  OK 6. Full Nil GSTR-3B portal flow persisted NIL_EVC + real ARN');

    // 7. Cash shortfall on portal raises CASH_LEDGER_SHORTFALL
    const shortfallTracker = { states: [] };
    Gstr3bPortalFilingService._test.setCustomLauncher(
      createPortalFlowPlaywright(shortfallTracker, { cashShortfall: true })
    );
    await assert.rejects(
      () =>
        Gstr3bPortalFilingService.startFilingSession({
          workspaceId: wsId,
          userId,
          gstin: '06AMIPK7866Q1Z3',
          period: '112026',
          isNil: false
        }),
      (err) => err.statusCode === 400 && err.errorCd === 'CASH_LEDGER_SHORTFALL'
    );
    assert.equal(shortfallTracker.states[0].closed, true);
    console.log('  OK 7. Cash shortfall in portal Table 6.1 returns CASH_LEDGER_SHORTFALL & closes browser');

    // 8. Cancel session cleans up resources cleanly
    const cancelTracker = { states: [] };
    Gstr3bPortalFilingService._test.setCustomLauncher(createPortalFlowPlaywright(cancelTracker));
    const cancelStart = await Gstr3bPortalFilingService.startFilingSession({
      workspaceId: wsId,
      userId,
      gstin: '06AMIPK7866Q1Z3',
      period: '112026',
      isNil: true
    });
    const cancelRes = await Gstr3bPortalFilingService.cancelFilingSession({
      filingSessionId: cancelStart.filingSessionId,
      workspaceId: wsId,
      userId
    });
    assert.equal(cancelRes.closed, true);
    assert.equal(cancelTracker.states[0].closed, true);
    assert.equal(Gstr3bPortalFilingService._test.activeSessions.size, 0);
    console.log('  OK 8. cancelFilingSession closes browser and clears session state');

    // 9. Access Denied page fails immediately (<1s) with CAPTCHA_REQUIRED + pool owner isolation
    const deniedTracker = { states: [] };
    Gstr3bPortalFilingService._test.setCustomLauncher(
      createPortalFlowPlaywright(deniedTracker, { initialStage: 'ACCESS_DENIED' })
    );
    await assert.rejects(
      () =>
        Gstr3bPortalFilingService.startFilingSession({
          workspaceId: wsId,
          userId,
          gstin: '06AMIPK7866Q1Z3',
          period: '112026',
          isNil: true
        }),
      (err) => err.statusCode === 400 && err.errorCd === 'CAPTCHA_REQUIRED' && err.details?.portalAuthRequired === true
    );
    assert.equal(deniedTracker.states[0].closed, true);

    const mockWarmPage = { isClosed: () => false };
    const mockWarmContext = { pages: () => [mockWarmPage], close: async () => {} };
    const mockWarmBrowser = { isConnected: () => true, close: async () => {}, on: () => {} };
    await PortalBrowserPool.storeWarmSession({
      workspaceId: wsId,
      ownerKey: `${wsId}:${userId}`,
      browser: mockWarmBrowser,
      context: mockWarmContext,
      page: mockWarmPage
    });
    assert.equal(
      await PortalBrowserPool.acquireWarmSession({ workspaceId: wsId, ownerKey: `${wsId}:${otherUserId}` }),
      null
    );
    const acquired = await PortalBrowserPool.acquireWarmSession({
      workspaceId: wsId,
      ownerKey: `${wsId}:${userId}`
    });
    assert.ok(acquired && acquired.page === mockWarmPage);
    await PortalBrowserPool._test.reset();
    console.log('  OK 9. /error/accessdenied fails fast with CAPTCHA_REQUIRED & PortalBrowserPool enforces owner isolation');

    console.log('\nAll 9 GSTR-3B In-App Portal Filing tests passed!');
  } finally {
    await Gstr3bPortalFilingService._test.reset();
    Workspace.findById = origWsFindById;
    Workspace.findByIdAndUpdate = origWsFindByIdAndUpdate;
    Filing.findOne = origFilingFindOne;
    Filing.findOneAndUpdate = origFilingUpdate;
    AuditLog.create = origAuditCreate;
    Gstr3bService.preparePayload = origPrepare;
    ReturnService.invalidateSummaryCache = origInvalidate;
    Gstr3bOffsetBot._test.markGstr3bPrepareButton = origMarkPrepare;
  }
}

main().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
