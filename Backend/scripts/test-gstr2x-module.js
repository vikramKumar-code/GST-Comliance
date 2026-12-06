'use strict';

require('dotenv').config();
process.env.NODE_ENV = 'test';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const taxpro = require('../src/services/providers/taxpro');
const { TaxProProvider } = taxpro;
const FinaggMock = require('../src/services/finagg.mock');
const FinaggService = require('../src/services/finagg.service');
const Gstr2xService = require('../src/services/gstr2x.service');
const { evcOtpSchema } = require('../src/middleware/validate');
const returnsController = require('../src/controllers/returns.controller');
const returnsRouter = require('../src/routes/returns.routes');

class MockHttpClient {
  constructor() {
    this.calls = [];
    this.handler = null;
  }

  setHandler(fn) {
    this.handler = fn;
  }

  async _dispatch(method, url, secondArg, thirdArg) {
    const hasBody = method === 'put' || method === 'post';
    const data = hasBody ? secondArg : undefined;
    const config = hasBody ? thirdArg : secondArg;
    this.calls.push({ method: method.toUpperCase(), url, data, config });
    if (!this.handler) return { status: 200, data: {} };
    return this.handler(method.toUpperCase(), url, data, config);
  }

  get(url, config) { return this._dispatch('get', url, config); }
  put(url, data, config) { return this._dispatch('put', url, data, config); }
  post(url, data, config) { return this._dispatch('post', url, data, config); }
}

async function runTests() {
  console.log('--- Running GSTR-2X (TDS & TCS Credit Received) Verification Tests ---');

  // 1. Official JSON schemas exist and parse cleanly
  const schemaFiles = [
    'gstr2x.tdstcs.response.schema.json',
    'gstr2x.saveRequest.schema.json',
    'gstr2x.fileRefId.response.schema.json'
  ];
  for (const file of schemaFiles) {
    const parsed = JSON.parse(fs.readFileSync(path.join(__dirname, '../src/schemas', file), 'utf8'));
    assert.equal(parsed.type, 'object');
  }
  console.log('✓ 1. All 3 official GSTR-2X JSON schemas exist and parse validly');

  // 2. evcOtpSchema allows GSTR2X / R2X
  assert.equal(
    evcOtpSchema.validate({
      gstin: '27AAAAA0000A1Z5',
      username: 'user1',
      pan: 'ABCDE1234F',
      form_type: 'GSTR2X',
      period: '102026'
    }).error,
    undefined
  );
  console.log('✓ 2. evcOtpSchema accepts GSTR2X form_type');

  // 3. TaxProProvider getGstr2xData + fallback lock + empty handling
  const mockHttp = new MockHttpClient();
  const provider = new TaxProProvider({
    httpClient: mockHttp,
    aspid: 'ASPID_TEST',
    password: 'PASS_TEST',
    apiProfile: 'legacy'
  });

  const gstin = '27AAAAA0000A1Z5';
  const username = 'demo_user';
  const token = 'TOK_2X';
  const period = '102026';

  mockHttp.setHandler(() => ({
    status: 200,
    data: {
      status_cd: '1',
      data: {
        req_time: '04-12-2026 20:45',
        tds: [],
        tdsa: [],
        tcs: [
          {
            ctin: '29AAFCI1234C1Z1',
            pos: '06',
            month: '102026',
            supR: 10000,
            retsupR: 0,
            supU: 40000,
            retsupU: 0,
            amt: 50000,
            iamt: 500,
            camt: 0,
            samt: 0,
            chksum: 'CHKSUMTCS01',
            flag: 'N'
          }
        ],
        tcsa: [],
        summary: {
          chksum: 'SUMCHK01',
          gstin,
          ret_period: period,
          tcs: {
            totalRec: 1,
            accepted: { tot_count: 1, tot_amt: 50000, tot_iamt: 500, tot_camt: 0, tot_samt: 0 },
            rejected: { tot_count: 0, tot_amt: 0, tot_iamt: 0, tot_camt: 0, tot_samt: 0 }
          }
        }
      }
    }
  }));

  const readRes = await provider.getGstr2xData(gstin, period, { username, token, recType: 'TCS' });
  assert.equal(readRes.success, true);
  assert.equal(readRes.empty, false);
  assert.equal(readRes.data.tcs.length, 1);
  assert.equal(mockHttp.calls.length, 1);
  assert.equal(mockHttp.calls[0].url, '/taxpayerapi/dec/v2.1/returns/tdstcscredit');
  assert.equal(mockHttp.calls[0].config.params.action, 'TDSTCS');
  assert.equal(mockHttp.calls[0].config.params.rec_type, 'TCS');
  assert.equal(mockHttp.calls[0].config.headers.userrole, 'GSTR2X');
  assert.equal(mockHttp.calls[0].config.headers.rtn_typ, 'GSTR2X');

  // Empty code returns clean empty array in 1 shot
  mockHttp.setHandler(() => {
    const err = new Error('No data');
    err.response = { status: 200, data: { status_cd: '0', error: { error_cd: 'RET13509', message: 'No record found' } } };
    throw err;
  });
  const emptyRes = await provider.getGstr2xData(gstin, period, { username, token });
  assert.equal(emptyRes.empty, true);
  assert.deepEqual(emptyRes.data.tcs, []);
  console.log('✓ 3. TaxProProvider.getGstr2xData verified (TDSTCS params, GSTR2X headers, single-call empty handling)');

  // 4. Local buildSavePayload guard prevents empty/bad TaxPro calls
  assert.throws(
    () => Gstr2xService.buildSavePayload(gstin, period, {
      tcs: [{ ctin: '29AAFCI1234C1Z1', month: '102026', chksum: 'ABC', flag: 'N' }]
    }),
    (err) => err.statusCode === 400
  );
  assert.throws(
    () => Gstr2xService.buildSavePayload(gstin, period, {
      tcs: [{ ctin: '29AAFCI1234C1Z1', month: '102026', chksum: 'ABC', flag: 'R', remarks: 'bad code!' }]
    }),
    (err) => err.statusCode === 400
  );

  const builtSave = Gstr2xService.buildSavePayload(gstin, period, {
    tcs: [
      { ctin: '29AAFCI1234C1Z1', pos: '06', month: '102026', supR: 10000, retsupR: 0, supU: 40000, retsupU: 0, amt: 50000, iamt: 500, camt: 0, samt: 0, chksum: 'CHKSUMTCS01', flag: 'A' },
      { ctin: '29AAFCI1234C1Z1', pos: '06', month: '102026', amt: 1000, iamt: 10, camt: 0, samt: 0, chksum: 'SKIPME', flag: 'N' }
    ]
  });
  assert.equal(builtSave.fp, period);
  assert.equal(builtSave.tcs.length, 1);
  assert.equal(builtSave.tcs[0].flag, 'A');

  mockHttp.setHandler(() => ({
    status: 200,
    data: { status_cd: '1', data: { reference_id: 'REF2XSAVE01' } }
  }));
  const saveRes = await provider.saveGstr2x(builtSave, { username, token });
  assert.equal(saveRes.reference_id, 'REF2XSAVE01');
  const saveCall = mockHttp.calls[mockHttp.calls.length - 1];
  assert.equal(saveCall.method, 'PUT');
  assert.equal(saveCall.url, '/taxpayerapi/dec/v2.1/returns/gstr2x');
  assert.equal(saveCall.config.params.action, 'RETSAVE');
  console.log('✓ 4. Gstr2xService.buildSavePayload local guard & PUT RETSAVE verified');

  // 5. TaxProProvider.fileGstr2x skips extra TDSTCS call when summaryData is passed
  const callsBeforeFile = mockHttp.calls.length;
  mockHttp.setHandler(() => ({
    status: 200,
    data: { status_cd: '1', data: { ack_num: 'AA2X2710260001Z' } }
  }));
  const fileRes = await provider.fileGstr2x(gstin, period, {
    username,
    token,
    pan: 'ABCDE1234F',
    otp: '123456',
    summaryData: {
      summary: {
        chksum: 'SUMCHK01',
        tcs: {
          accepted: { tot_count: 1, tot_amt: 50000, tot_iamt: 500, tot_camt: 0, tot_samt: 0 },
          rejected: { tot_count: 0, tot_amt: 0, tot_iamt: 0, tot_camt: 0, tot_samt: 0 }
        }
      }
    }
  });
  assert.equal(fileRes.ack_num, 'AA2X2710260001Z');
  assert.equal(mockHttp.calls.slice(callsBeforeFile).length, 1, 'fileGstr2x should use 1 single RETFILE call when summaryData is supplied');
  const fileCall = mockHttp.calls[mockHttp.calls.length - 1];
  assert.equal(fileCall.url, '/taxpayerapi/dec/v2.1/returns/gstr2x/file');
  assert.equal(fileCall.config.params.action, 'RETFILE');
  assert.equal(fileCall.config.params.st, 'EVC');
  assert.equal(fileCall.config.params.sid, 'ABCDE1234F|123456');
  const parsedFileBody = JSON.parse(fileCall.data);
  assert.equal(parsedFileBody.chksum, 'SUMCHK01');
  assert.equal(parsedFileBody.tcs.accepted.tot_iamt, 500);

  // Verify RT_FIL_10 triggers automatic SharedAPI.ProceedToFileGSTRAsync (RETNEWPTF FormNo=GSTR2X) without wasting upfront call otherwise
  let rtfAttempt = 0;
  mockHttp.setHandler((method, url) => {
    if (url.includes('/gstrptf')) {
      return { status: 200, data: { status_cd: '1', data: { reference_id: 'PROCEED_2X_REF', isSync: 'Y' } } };
    }
    if (url.includes('/gstr2x/file')) {
      rtfAttempt += 1;
      if (rtfAttempt === 1) {
        const err = new Error('Proceed needed');
        err.response = { status: 400, data: { status_cd: '0', error: { error_cd: 'RT_FIL_10', message: 'Proceed to file required' } } };
        throw err;
      }
      return { status: 200, data: { status_cd: '1', data: { ack_num: 'AA2XPROCEED01' } } };
    }
    return { status: 200, data: { status_cd: '1', data: {} } };
  });
  const autoProceedRes = await provider.fileGstr2x(gstin, period, {
    username,
    token,
    pan: 'ABCDE1234F',
    otp: '123456',
    summaryData: { summary: { chksum: 'SUMCHK01' } }
  });
  assert.equal(autoProceedRes.ack_num, 'AA2XPROCEED01');
  assert.ok(mockHttp.calls.some((c) => c.url.includes('/gstrptf') && JSON.parse(JSON.stringify(c.data)).FormNo === 'GSTR2X'));
  console.log('✓ 5. TaxProProvider.fileGstr2x (single-shot EVC RETFILE + RT_FIL_10 proceed fallback) verified');

  // 6. Gstr2xService TTL cache & deduplication + FinaggMock + Routes check
  const prevEnv = process.env.NODE_ENV;
  const origGet2x = FinaggService.getGstr2xData;
  const origProvName = FinaggService.getProviderNameSafe;
  try {
    process.env.NODE_ENV = 'development';
    Gstr2xService.clearCache();
    let fetchHits = 0;
    FinaggService.getProviderNameSafe = () => 'mock';
    FinaggService.getGstr2xData = async (g, p, opts) => {
      fetchHits += 1;
      return FinaggMock.getGstr2xData(g, p, opts);
    };
    const r1 = await Gstr2xService.getGstr2xData(gstin, period, {});
    const r2 = await Gstr2xService.getGstr2xData(gstin, period, {});
    assert.equal(r1.cached, false);
    assert.equal(r2.cached, true);
    assert.equal(fetchHits, 1, 'TTL cache must serve second GSTR-2X read without extra API call');
  } finally {
    process.env.NODE_ENV = prevEnv;
    FinaggService.getGstr2xData = origGet2x;
    FinaggService.getProviderNameSafe = origProvName;
  }

  assert.equal(typeof returnsController.getGstr2x, 'function');
  assert.equal(typeof returnsController.saveGstr2x, 'function');
  assert.equal(typeof returnsController.fileGstr2xWithEvc, 'function');
  const routePaths = returnsRouter.stack.filter((l) => l.route).map((l) => l.route.path);
  assert.ok(routePaths.includes('/gstr2x'));
  assert.ok(routePaths.includes('/gstr2x/save'));
  assert.ok(routePaths.includes('/gstr2x/file-evc'));
  console.log('✓ 6. Gstr2xService cache, FinaggMock, controller & router paths verified');

  console.log('\n🎉 ALL GSTR-2X VERIFICATION TESTS PASSED (100%)!');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});

