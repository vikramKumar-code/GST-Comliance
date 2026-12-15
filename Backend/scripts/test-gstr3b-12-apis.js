'use strict';
process.env.NODE_ENV = 'test';
process.env.TAXPRO_GSP_IP_USR = '127.0.0.1';

const assert = require('assert');
const TaxProProvider = require('../src/services/providers/taxpro').constructor;
const FinaggService = require('../src/services/finagg.service');
const FinaggMock = require('../src/services/finagg.mock');

async function testAll12Gstr3bApis() {
  console.log('--- Testing GSTR-3B TaxPro v7.0/v7.1 and legacy routes ---\n');

  const gstin = '06AFAPT9615D1ZH';
  const period = '102026';
  const username = 'testuser';
  const gstToken = 'token_abc123';

  // Track all dispatched calls
  const dispatchedCalls = [];

  class FakeHttpClient {
    async get(path, config = {}) {
      dispatchedCalls.push({ method: 'GET', path, config });
      return {
        status: 200,
        data: {
          status_cd: '1',
          data: {
            ret_period: period,
            sec_sum: [],
            itc_elg: {},
            intr_details: {},
            itc_bal: { igst: 100 },
            open_bal: { igst: 200 },
            rcm_bal: { igst: 300 },
            cash_bal: {},
            tx_pmt: {}
          }
        }
      };
    }

    async post(path, body, config = {}) {
      dispatchedCalls.push({ method: 'POST', path, body, config });
      return {
        status: 200,
        data: {
          status_cd: '1',
          reference_id: 'REF-POST-123',
          data: {
            ack_num: 'ARN-FILE-999',
            val_res: 'VALID',
            ret_period: period
          }
        }
      };
    }

    async put(path, body, config = {}) {
      dispatchedCalls.push({ method: 'PUT', path, body, config });
      return {
        status: 200,
        data: {
          status_cd: '1',
          reference_id: 'REF-PUT-123',
          message: 'Payment of tax successfully done',
          data: {
            message: 'Payment of tax successfully done'
          }
        }
      };
    }
  }

  const fakeClient = new FakeHttpClient();
  const provider = new TaxProProvider({
    baseURL: 'https://gstsandbox.charteredinfo.com',
    aspid: 'TEST_ASPID',
    password: 'TEST_PASSWORD',
    httpClient: fakeClient,
    apiProfile: 'current'
  });

  const opts = { gstin, username, token: gstToken, gstToken };

  // 1. AUTOLIAB: GET /taxpayerapi/dec/v7.0/returns/gstr3b?action=AUTOLIAB
  dispatchedCalls.length = 0;
  const resAutoLiab = await provider.getGstr3bAutoLiab(gstin, period, opts);
  assert.equal(resAutoLiab.success, true);
  assert.equal(dispatchedCalls[0].method, 'GET');
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.params.action, 'AUTOLIAB');
  console.log('✓ 1. AUTOLIAB (Get ITC Liability Auto Calc Details) - GET verified');

  // 2. RETINT: GET /taxpayerapi/dec/v7.0/returns/gstr3b?action=RETINT
  dispatchedCalls.length = 0;
  const resRetInt = await provider.getGstr3bRetInt(gstin, period, opts);
  assert.equal(resRetInt.success, true);
  assert.equal(dispatchedCalls[0].method, 'GET');
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.params.action, 'RETINT');
  console.log('✓ 2. RETINT (Get System Calculated interest) - GET verified');

  // 3. RETSAVE: PUT /taxpayerapi/dec/v7.0/returns/gstr3b?action=RETSAVE
  dispatchedCalls.length = 0;
  const resSave = await provider.saveGstr3b({ gstin, ret_period: period, sup_details: {} }, opts);
  assert.equal(resSave.success, true);
  assert.equal(dispatchedCalls[0].method, 'PUT');
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.params.action, 'RETSAVE');
  assert.equal(dispatchedCalls[0].config.headers.api_version, '7.0');
  assert.equal(dispatchedCalls[0].config.headers.userrole, 'GSTR3B');
  assert.equal(dispatchedCalls[0].config.headers.rtn_typ, 'GSTR3B');
  console.log('✓ 3. RETSAVE (Save GSTR3B data) - PUT verified with api_version=7.0');

  // 4. RETSUM: GET /taxpayerapi/dec/v7.0/returns/gstr3b?action=RETSUM
  dispatchedCalls.length = 0;
  const resSum = await provider.getGstr3bRetSum(gstin, period, opts);
  assert.ok(resSum);
  assert.equal(dispatchedCalls[0].method, 'GET');
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.params.action, 'RETSUM');
  assert.equal(dispatchedCalls[0].config.headers.aspid, 'TEST_ASPID');
  assert.equal(dispatchedCalls[0].config.headers.password, 'TEST_PASSWORD');
  console.log('✓ 4. RETSUM (Get GSTR3B Details) - GET verified');

  const providerWithoutAspCredentials = new TaxProProvider({
    baseURL: 'https://gstsandbox.charteredinfo.com',
    aspid: '',
    password: '',
    httpClient: fakeClient,
    apiProfile: 'current'
  });
  await assert.rejects(
    providerWithoutAspCredentials.getGstr3bRetSum(gstin, period, opts),
    (err) => err.message.includes('TAXPRO_ASPID, TAXPRO_PASSWORD')
  );

  // 5. RETOFFSET: PUT /taxpayerapi/dec/v7.0/returns/gstr3b?action=RETOFFSET
  dispatchedCalls.length = 0;
  const resOffset = await provider.offsetGstr3b(period, {
    ...opts,
    body: {
      pdcash: [{
        liab_ldg_id: 30002,
        trans_typ: 30002,
        ipd: 100,
        cpd: 0,
        spd: 0,
        cspd: 0,
        i_intrpd: 0,
        c_intrpd: 0,
        s_intrpd: 0,
        cs_intrpd: 0,
        c_lfeepd: 0,
        s_lfeepd: 0
      }]
    }
  });
  assert.equal(resOffset.success, true);
  assert.equal(dispatchedCalls[0].method, 'PUT');
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.params.action, 'RETOFFSET');
  console.log('✓ 5. RETOFFSET (Offset Liability GSTR3B data) - PUT verified');

  // 6. RETFILE: POST /taxpayerapi/dec/v7.0/returns/gstr3b?action=RETFILE
  dispatchedCalls.length = 0;
  const resFile = await provider.fileGstr3b(period, {
    ...opts,
    pan: 'ABCDE1234F',
    otp: '123456',
    finalSummaryData: { gstin, ret_period: period, sup_details: {}, itc_elg: {} },
    finalSummaryRaw: '{}'
  });
  assert.equal(resFile.success, true);
  assert.equal(resFile.arn, 'ARN-FILE-999');
  const fileCall = dispatchedCalls.find(c => c.config?.params?.action === 'RETFILE');
  assert.ok(fileCall, 'RETFILE must be dispatched');
  assert.equal(fileCall.method, 'POST');
  assert.equal(fileCall.path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(fileCall.config.headers.api_version, '7.0');
  assert.equal(fileCall.config.headers.userrole, 'GSTR3B');
  assert.equal(fileCall.config.headers.rtn_typ, 'GSTR3B');
  assert.ok(fileCall.config.params.sid, 'RETFILE must have sid parameter');
  assert.ok(fileCall.config.params.sign, 'RETFILE must have sign parameter');
  console.log('✓ 6. RETFILE (File GSTR3B data) - POST verified with sid/sign/api_version=7.0');

  dispatchedCalls.length = 0;
  const resNilFile = await provider.fileGstr3b(period, {
    ...opts,
    pan: 'ABCDE1234F',
    otp: '123456',
    isNil: true,
    finalSummaryData: { gstin, ret_period: period },
    finalSummaryRaw: JSON.stringify({ gstin, ret_period: period })
  });
  assert.equal(resNilFile.success, true);
  const nilFileCall = dispatchedCalls.find(c => c.config?.params?.action === 'RETFILE');
  assert.ok(nilFileCall, 'Nil GSTR-3B must dispatch RETFILE after its summary is supplied');
  assert.deepEqual(JSON.parse(nilFileCall.body), {
    gstin,
    ret_period: period,
    isnil: 'Y'
  });
  assert.equal(nilFileCall.config.params.st, 'EVC');
  assert.equal(nilFileCall.config.params.sid, 'ABCDE1234F|123456');
  assert.equal(nilFileCall.config.headers.gstin, gstin);
  assert.equal(nilFileCall.config.headers.ret_period, period);
  console.log('✓ 6a. Nil GSTR-3B RETFILE sends the TaxPro EVC request with isnil=Y and matching headers');

  // 7. RETBKP: PUT /taxpayerapi/dec/v7.0/returns/gstr3b?action=RETBKP
  dispatchedCalls.length = 0;
  const resBkp = await provider.saveGstr3bPastLiabilityBreakup(gstin, period, { liab_breakup: [] }, opts);
  assert.equal(resBkp.success, true);
  assert.equal(dispatchedCalls[0].method, 'PUT');
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.params.action, 'RETBKP');
  assert.equal(dispatchedCalls[0].config.headers.api_version, '7.0');
  assert.equal(dispatchedCalls[0].config.headers.userrole, 'GSTR3B');
  assert.equal(dispatchedCalls[0].config.headers.rtn_typ, 'GSTR3B');
  console.log('✓ 7. RETBKP (Save past liability breakup) - PUT verified with api_version=7.0');

  // 8. VALID: POST /taxpayerapi/dec/v7.0/returns/gstr3b?action=VALID
  dispatchedCalls.length = 0;
  const resValid = await provider.validateGstr3bAutoCalculated(gstin, period, { val_data: {} }, opts);
  assert.equal(resValid.success, true);
  assert.equal(dispatchedCalls[0].method, 'POST');
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.params.action, 'VALID');
  assert.equal(dispatchedCalls[0].config.headers.api_version, '7.0');
  assert.equal(dispatchedCalls[0].config.headers.userrole, 'GSTR3B');
  assert.equal(dispatchedCalls[0].config.headers.rtn_typ, 'GSTR3B');
  console.log('✓ 8. VALID (Validate GSTR3B against AutoCalculated data) - POST verified');

  // 9. CMPINT: POST /taxpayerapi/dec/v7.0/returns/gstr3b?action=CMPINT
  dispatchedCalls.length = 0;
  const resCmpInt = await provider.recomputeGstr3bInterest(gstin, period, opts);
  assert.equal(resCmpInt.success, true);
  assert.equal(dispatchedCalls[0].method, 'POST');
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.params.action, 'CMPINT');
  assert.equal(dispatchedCalls[0].config.headers.api_version, '7.0');
  assert.equal(dispatchedCalls[0].config.headers.userrole, 'GSTR3B');
  assert.equal(dispatchedCalls[0].config.headers.rtn_typ, 'GSTR3B');
  console.log('✓ 9. CMPINT (Re-compute interest) - POST verified');

  // 10. CLOSINGBAL: GET /taxpayerapi/dec/v7.0/returns/gstr3b?action=CLOSINGBAL
  dispatchedCalls.length = 0;
  const resClosing = await provider.getGstr3bItcReversalBalance(gstin, period, opts);
  assert.equal(resClosing.success, true);
  assert.equal(dispatchedCalls[0].method, 'GET');
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.params.action, 'CLOSINGBAL');
  console.log('✓ 10. CLOSINGBAL (Get ITC Reversal Balance) - GET verified');

  // 11. OPENINGBAL: GET /taxpayerapi/dec/v7.0/returns/gstr3b?action=OPENINGBAL
  dispatchedCalls.length = 0;
  const resOpening = await provider.getGstr3bOpeningBalance(gstin, period, opts);
  assert.equal(resOpening.success, true);
  assert.equal(dispatchedCalls[0].method, 'GET');
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.params.action, 'OPENINGBAL');
  console.log('✓ 11. OPENINGBAL (Get Opening Balance) - GET verified');

  // 12. SAVEOB: POST /taxpayerapi/dec/v7.0/returns/gstr3b?action=SAVEOB
  dispatchedCalls.length = 0;
  const resSaveOb = await provider.saveGstr3bOpeningBalance(gstin, period, { open_bal: {} }, {
    ...opts,
    signType: 'EVC',
    signId: 'TEST_ID',
    sign: 'TEST_SIGN'
  });
  assert.equal(resSaveOb.success, true);
  assert.equal(dispatchedCalls[0].method, 'POST');
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.params.action, 'SAVEOB');
  assert.equal(dispatchedCalls[0].config.headers.api_version, '7.0');
  assert.equal(dispatchedCalls[0].config.headers.userrole, 'GSTR3B');
  assert.equal(dispatchedCalls[0].config.headers.rtn_typ, 'GSTR3B');
  console.log('✓ 12. SAVEOB (Save Opening Balance) - POST verified with api_version=7.0');

  // 13. RCMCLOSINGBAL & RCMOPNBAL (Get RCM Closing & Opening Balance)
  dispatchedCalls.length = 0;
  const resRcm = await provider.getGstr3bLatestRcmBalance(gstin, period, opts);
  assert.equal(resRcm.success, true);
  assert.equal(dispatchedCalls[0].method, 'GET');
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.params.action, 'RCMCLOSINGBAL');

  dispatchedCalls.length = 0;
  const resRcmOpn = await provider.getGstr3bRcmOpeningBalance(gstin, period, opts);
  assert.equal(resRcmOpn.success, true);
  assert.equal(dispatchedCalls[0].method, 'GET');
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.params.action, 'RCMOPNBAL');
  console.log('✓ 13. RCMCLOSINGBAL & RCMOPNBAL (RCM Closing & Opening Balance) - GET verified');

  // 14. FinaggMock supports all APIs
  console.log('\n--- Testing FinaggMock for All APIs ---');
  assert.ok((await FinaggMock.getGstr3bAutoLiab(gstin, period)).success);
  assert.ok((await FinaggMock.getGstr3bRetInt(gstin, period)).success);
  assert.ok((await FinaggMock.saveGstr3b({ gstin, ret_period: period })).success);
  assert.ok((await FinaggMock.getGstr3bRetSum(gstin, period)).data);
  assert.ok((await FinaggMock.offsetGstr3b(period)).success);
  assert.ok((await FinaggMock.fileGstr3b(period)).success);
  assert.ok((await FinaggMock.saveGstr3bPastLiabilityBreakup(gstin, period, {})).success);
  assert.ok((await FinaggMock.validateGstr3bAutoCalculated(gstin, period, {})).success);
  assert.ok((await FinaggMock.recomputeGstr3bInterest(gstin, period)).success);
  assert.ok((await FinaggMock.getGstr3bItcReversalBalance(gstin, period)).success);
  assert.ok((await FinaggMock.getGstr3bOpeningBalance(gstin, period)).success);
  assert.ok((await FinaggMock.saveGstr3bOpeningBalance(gstin, period, {})).success);
  assert.ok((await FinaggMock.getGstr3bLatestRcmBalance(gstin, period)).success);
  assert.ok((await FinaggMock.getGstr3bRcmOpeningBalance(gstin, period)).success);
  console.log('✓ 14. FinaggMock implements all GSTR-3B APIs');

  // 15. Legacy profile GSTR-3B methods always attach 32-char txn, aspid, password, and auth-token headers
  const legacyProvider = new TaxProProvider({
    baseURL: 'https://gstsandbox.charteredinfo.com',
    aspid: 'TEST_ASPID',
    password: 'TEST_PASSWORD',
    httpClient: fakeClient,
    apiProfile: 'legacy'
  });
  dispatchedCalls.length = 0;
  await legacyProvider.getGstr3bRetSum(gstin, period, opts);
  await legacyProvider.getGstr3bAutoLiab(gstin, period, opts);
  await legacyProvider.getGstr3bRetInt(gstin, period, opts);
  await legacyProvider.validateGstr3bAutoCalculated(gstin, period, { gstin, ret_period: period }, opts);
  await legacyProvider.recomputeGstr3bInterest(gstin, period, opts);
  await legacyProvider.getGstr3bItcReversalBalance(gstin, period, opts);
  await legacyProvider.getGstr3bOpeningBalance(gstin, period, opts);
  await legacyProvider.saveGstr3bOpeningBalance(gstin, period, { opnbal: { igst: 0, cgst: 0, sgst: 0, cess: 0 } }, opts);
  await legacyProvider.getGstr3bLatestRcmBalance(gstin, period, opts);
  await legacyProvider.saveGstr3bPastLiabilityBreakup(gstin, period, { breakup: [] }, opts);
  await legacyProvider.offsetGstr3b(period, {
    ...opts,
    body: {
      pdcash: [{
        liab_ldg_id: 0,
        trans_typ: 30002,
        ipd: 100,
        cpd: 0,
        spd: 0,
        cspd: 0,
        i_intrpd: 0,
        c_intrpd: 0,
        s_intrpd: 0,
        cs_intrpd: 0,
        c_lfeepd: 0,
        s_lfeepd: 0
      }],
      pdnls: []
    }
  });
  assert.equal(dispatchedCalls.length, 11);
  const seenTxns = new Set();
  for (const call of dispatchedCalls) {
    assert.equal(call.path, '/taxpayerapi/dec/v0.3/returns/gstr3b');
    assert.match(call.config.headers.txn, /^[0-9a-f]{32}$/, `Missing 32-char txn header on ${call.config.params.action}`);
    assert.equal(call.config.headers.aspid, 'TEST_ASPID');
    assert.equal(call.config.headers.password, 'TEST_PASSWORD');
    assert.equal(call.config.headers['auth-token'], gstToken);
    assert.equal(call.config.headers.api_version, '0.3');
    seenTxns.add(call.config.headers.txn);
  }
  assert.equal(seenTxns.size, 11, 'Each legacy GSTR-3B call must get a unique txn ID');
  console.log('✓ 15. Legacy GSTR-3B v0.3 methods include unique txn, aspid, password & auth-token headers');

  // 16. GSTR-3B can use v7.1 without moving GSTR-1 off the legacy profile
  const scopedProvider = new TaxProProvider({
    baseURL: 'https://gstsandbox.charteredinfo.com',
    aspid: 'TEST_ASPID',
    password: 'TEST_PASSWORD',
    httpClient: fakeClient,
    apiProfile: 'legacy',
    gstr3bApiProfile: 'current',
    gstr3bApiVersion: '7.1'
  });
  dispatchedCalls.length = 0;
  await scopedProvider.getGstr3bRetSum(gstin, period, opts);
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.1/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.headers.aspid, 'TEST_ASPID');
  assert.equal(dispatchedCalls[0].config.headers.password, 'TEST_PASSWORD');
  assert.equal(dispatchedCalls[0].config.headers.api_version, '7.1');
  assert.equal(dispatchedCalls[0].config.headers.userrole, 'GSTR3B');
  assert.equal(dispatchedCalls[0].config.params.action, 'RETSUM');
  assert.equal(dispatchedCalls[0].config.params.aspid, undefined);

  dispatchedCalls.length = 0;
  await scopedProvider.getReturn('GSTR3B', gstin, period, gstToken, username);
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.1/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.headers.api_version, '7.1');
  assert.equal(dispatchedCalls[0].config.params.action, 'RETSUM');

  dispatchedCalls.length = 0;
  await scopedProvider.getReturn('GSTR1', gstin, period, gstToken, username);
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v2.0/returns/gstr1');
  assert.equal(dispatchedCalls[0].config.headers.aspid, 'TEST_ASPID');
  assert.equal(dispatchedCalls[0].config.headers['auth-token'], gstToken);
  console.log('✓ 16. GSTR-3B APIs use v7.1 while GSTR-1 stays on legacy v2.0');

  // 17. Stale TAXPRO_GSTR3B_API_VERSION=0.3 in env must not downgrade gstr3bApiProfile='current' from v7.0
  const prev3bVer = process.env.TAXPRO_GSTR3B_API_VERSION;
  const prev3bProf = process.env.TAXPRO_GSTR3B_API_PROFILE;
  try {
    process.env.TAXPRO_GSTR3B_API_PROFILE = 'current';
    process.env.TAXPRO_GSTR3B_API_VERSION = '0.3';
    const envGuardedProvider = new TaxProProvider({
      baseURL: 'https://gstsandbox.charteredinfo.com',
      aspid: 'TEST_ASPID',
      password: 'TEST_PASSWORD',
      httpClient: fakeClient
    });
    assert.equal(envGuardedProvider.getGstr3bRouteConfig().apiVersion, '7.0');
    assert.equal(envGuardedProvider.getGstr3bRouteConfig().path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  } finally {
    if (prev3bVer === undefined) delete process.env.TAXPRO_GSTR3B_API_VERSION;
    else process.env.TAXPRO_GSTR3B_API_VERSION = prev3bVer;
    if (prev3bProf === undefined) delete process.env.TAXPRO_GSTR3B_API_PROFILE;
    else process.env.TAXPRO_GSTR3B_API_PROFILE = prev3bProf;
  }
  console.log('✓ 17. Stale TAXPRO_GSTR3B_API_VERSION=0.3 cannot downgrade current GSTR-3B profile from v7.0');

  // 18. Current v7.0 VALID, CMPINT, SAVEOB, RETBKP keep metadata in headers (not query) & CMPINT sends required body
  dispatchedCalls.length = 0;
  await provider.validateGstr3bAutoCalculated(gstin, period, { gstin, ret_period: period }, opts);
  await provider.recomputeGstr3bInterest(gstin, period, opts);
  await provider.saveGstr3bOpeningBalance(gstin, period, { opnbal: { igst: 0, cgst: 0, sgst: 0, cess: 0 } }, {
    ...opts,
    signType: 'EVC',
    signId: 'ABCDE1234F',
    sign: 'TEST_SIGN'
  });
  await provider.saveGstr3bPastLiabilityBreakup(gstin, period, { breakup: [] }, opts);
  for (const call of dispatchedCalls) {
    assert.equal(call.config.params.api_version, undefined, `Query params must not duplicate api_version on ${call.config.params.action}`);
    assert.equal(call.config.params.userrole, undefined, `Query params must not duplicate userrole on ${call.config.params.action}`);
    assert.equal(call.config.params.rtn_typ, undefined, `Query params must not duplicate rtn_typ on ${call.config.params.action}`);
    assert.equal(call.config.headers.api_version, '7.0');
    assert.equal(call.config.headers.userrole, 'GSTR3B');
    assert.equal(call.config.headers.rtn_typ, 'GSTR3B');
  }
  assert.deepEqual(dispatchedCalls[1].body, { gstin, ret_period: period }, 'CMPINT POST body must include gstin & ret_period');
  console.log('✓ 18. Current v7.0 VALID/CMPINT/SAVEOB/RETBKP clean query params & CMPINT schema body verified');

  // 19. RETSTATUS uses TaxPro documented v0.3 endpoint for GSTR-3B (with fallback) and v1.1 for GSTR-1
  const statusClient = {
    calls: [],
    async get(path, config) {
      this.calls.push({ path, config });
      return { status: 200, data: { status_cd: '1', data: { status_cd: 'P', form_typ: config.headers.rtn_typ } } };
    }
  };
  const statusProvider = new TaxProProvider({
    baseURL: 'https://gstsandbox.charteredinfo.com',
    aspid: 'TEST_ASPID',
    password: 'TEST_PASSWORD',
    httpClient: statusClient,
    apiProfile: 'legacy',
    gstr3bApiProfile: 'current'
  });
  await statusProvider.trackStatus('REF-3B-1', { gstin, username, token: gstToken, returnType: 'GSTR3B', period });
  await statusProvider.trackStatus('REF-1-1', { gstin, username, token: gstToken, returnType: 'GSTR1', period });
  assert.equal(statusClient.calls[0].path, '/taxpayerapi/dec/v0.3/returns');
  assert.equal(statusClient.calls[0].config.headers.api_version, '0.3');
  assert.equal(statusClient.calls[1].path, '/taxpayerapi/dec/v1.1/returns');
  console.log('✓ 19. RETSTATUS routes GSTR-3B to documented v0.3 endpoint and preserves GSTR-1 v1.1');

  // 20. Ledger v0.3 (BAL, CASH, ITC) & Liability Ledger v2.0 (TAX with DD/MM/YYYY date range)
  dispatchedCalls.length = 0;
  await provider.getCashItcBalance(gstin, '112026', opts);
  await provider.getCashLedgerDetails(gstin, '112026', opts);
  await provider.getItcLedgerDetails(gstin, '112026', opts);
  await provider.getLiabilityLedgerDetails(gstin, '022024', opts);
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v0.3/ledgers');
  assert.equal(dispatchedCalls[0].config.params.action, 'BAL');
  assert.equal(dispatchedCalls[0].config.headers.api_version, '0.3');
  assert.equal(dispatchedCalls[1].path, '/taxpayerapi/dec/v0.3/ledgers');
  assert.equal(dispatchedCalls[1].config.params.action, 'CASH');
  assert.equal(dispatchedCalls[1].config.params.fr_dt, '01/11/2026');
  assert.equal(dispatchedCalls[1].config.params.to_dt, '30/11/2026');
  assert.equal(dispatchedCalls[2].path, '/taxpayerapi/dec/v0.3/ledgers');
  assert.equal(dispatchedCalls[2].config.params.action, 'ITC');
  assert.equal(dispatchedCalls[2].config.params.fr_dt, '01/11/2026');
  assert.equal(dispatchedCalls[2].config.params.to_dt, '30/11/2026');
  assert.equal(dispatchedCalls[3].path, '/taxpayerapi/dec/v2.0/ledgers');
  assert.equal(dispatchedCalls[3].config.params.action, 'TAX');
  assert.equal(dispatchedCalls[3].config.headers.api_version, '2.0');
  assert.equal(dispatchedCalls[3].config.params.fr_dt, '01/02/2024');
  assert.equal(dispatchedCalls[3].config.params.to_dt, '29/02/2024');
  assert.equal(dispatchedCalls[3].config.params.password, undefined);
  console.log('✓ 20. Ledger v0.3 (BAL/CASH/ITC) & Liability Ledger v2.0 (TAX DD/MM/YYYY) verified');

  // 21. Gstr3bService.offsetLiabilities handles LG9053 on full-ITC zero-cash with fresh BAL check & pditcOnly retry
  const Gstr3bService = require('../src/services/gstr3b.service');
  const offsetPayloadsSent = [];
  let offsetAttempts = 0;
  let balFetched = 0;
  const lg9053Provider = {
    getGstr3bRetSum: async () => ({
      data: {
        ret_status: 'SAVED',
        itc_elg: { itc_net: { iamt: 500, camt: 0, samt: 0, csamt: 0 } },
        tx_pmt: {
          net_tax_pay: [{ trans_typ: 30002, trans_desc: 'Other than reverse charge', liab_ldg_id: 0, igst: { tx: 500, intr: 0 }, cgst: { tx: 0, intr: 0, fee: 0 }, sgst: { tx: 0, intr: 0, fee: 0 }, cess: { tx: 0, intr: 0 } }]
        }
      }
    }),
    getCashItcBalance: async () => {
      balFetched += 1;
      return {
        data: {
          cash_bal: { igst: { tx: 0, intr: 0, fee: 0 }, cgst: { tx: 0, intr: 0, fee: 0 }, sgst: { tx: 0, intr: 0, fee: 0 }, cess: { tx: 0, intr: 0, fee: 0 } },
          itc_bal: { igst_bal: 1000, cgst_bal: 0, sgst_bal: 0, cess_bal: 0 }
        }
      };
    },
    offsetGstr3b: async (_prd, { body }) => {
      offsetAttempts += 1;
      offsetPayloadsSent.push(body);
      if (offsetAttempts === 1) {
        const err = new Error('Cash Validation Failed');
        err.errorCd = 'LG9053';
        throw err;
      }
      return { success: true, message: 'Payment of tax successfully done' };
    }
  };
  const lgRes = await Gstr3bService.offsetLiabilities(null, gstin, period, {
    provider: lg9053Provider,
    username,
    gstToken,
    body: {
      pdcash: [{ liab_ldg_id: 0, trans_typ: 30002, ipd: 0, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }],
      pditc: { liab_ldg_id: 0, trans_typ: 30002, i_pdi: 500, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0 },
      nettaxpay: [{ trans_typ: 30002, trans_desc: 'Other than reverse charge', liab_ldg_id: 0, igst: { tx: 500, intr: 0 }, cgst: { tx: 0, intr: 0, fee: 0 }, sgst: { tx: 0, intr: 0, fee: 0 }, cess: { tx: 0, intr: 0 } }],
      pdnls: []
    }
  });
  assert.equal(lgRes.success, true);
  assert.ok(balFetched >= 2, 'Must re-fetch fresh BAL on LG9053');
  assert.equal(offsetPayloadsSent.length, 2);
  assert.equal(offsetPayloadsSent[1].pdcash, undefined, 'pditcOnly retry must omit zero pdcash');
  assert.equal(offsetPayloadsSent[1].nettaxpay, undefined, 'pditcOnly retry must omit nettaxpay');
  assert.equal(offsetPayloadsSent[1].pditc.liab_ldg_id, 0);
  console.log('✓ 21. Gstr3bService.offsetLiabilities LG9053 fresh BAL check & pditcOnly retry verified');

  // 22. Current profile fileGstr3b sends std EVC mode first & SAVEOB omits unsigned st/sid/sign params
  const { computeTaxProEvcSignature } = require('../src/services/providers/taxpro');
  dispatchedCalls.length = 0;
  await provider.saveGstr3bOpeningBalance(gstin, period, { opnbal: { igst: 0, cgst: 0, sgst: 0, cess: 0 }, action: 'S' }, opts);
  assert.equal(dispatchedCalls[0].config.params.action, 'SAVEOB');
  assert.equal(dispatchedCalls[0].config.params.st, undefined, 'Unsigned SAVEOB must omit empty st');
  assert.equal(dispatchedCalls[0].config.params.sid, undefined, 'Unsigned SAVEOB must omit empty sid');
  assert.equal(dispatchedCalls[0].config.params.sign, undefined, 'Unsigned SAVEOB must omit empty sign');

  dispatchedCalls.length = 0;
  const stdPayload = JSON.stringify({ gstin, ret_period: period, isnil: 'Y' });
  const expectedStdSign = computeTaxProEvcSignature(stdPayload, 'ABCDE1234F', '123456', 'std');
  await provider.fileGstr3b(period, {
    ...opts,
    pan: 'ABCDE1234F',
    otp: '123456',
    isNil: true,
    finalSummaryData: { gstin, ret_period: period },
    finalSummaryRaw: stdPayload
  });
  assert.equal(dispatchedCalls.length, 1, 'Current v7.0 fileGstr3b must succeed on first std attempt without wasting double call');
  assert.equal(dispatchedCalls[0].config.params.sign, expectedStdSign, 'Current v7.0 fileGstr3b must try std EVC mode first');
  console.log('✓ 22. Current v7.0 std-first EVC signature & clean unsigned SAVEOB params verified');

  console.log('\n======================================================');
  console.log('🎉 GSTR-3B TaxPro profile/version routing fully verified!');
  console.log('======================================================\n');
}

testAll12Gstr3bApis().catch((err) => {
  console.error('❌ GSTR-3B TEST FAILED:', err);
  process.exit(1);
});
