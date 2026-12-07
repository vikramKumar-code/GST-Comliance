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
  console.log('✓ 6a. Nil GSTR-3B RETFILE sends the TaxPro EVC request with isnil=Y');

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

  // 13. RCM (Get Latest RCM Balance)
  dispatchedCalls.length = 0;
  const resRcm = await provider.getGstr3bLatestRcmBalance(gstin, period, opts);
  assert.equal(resRcm.success, true);
  assert.equal(dispatchedCalls[0].method, 'GET');
  assert.equal(dispatchedCalls[0].path, '/taxpayerapi/dec/v7.0/returns/gstr3b');
  assert.equal(dispatchedCalls[0].config.params.action, 'RCM');
  console.log('✓ 13. RCM (Get Latest RCM Balance) - GET verified');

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

  console.log('\n======================================================');
  console.log('🎉 GSTR-3B TaxPro profile/version routing fully verified!');
  console.log('======================================================\n');
}

testAll12Gstr3bApis().catch((err) => {
  console.error('❌ GSTR-3B TEST FAILED:', err);
  process.exit(1);
});
