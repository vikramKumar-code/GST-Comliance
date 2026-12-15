'use strict';

require('dotenv').config();

const assert = require('assert/strict');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';

const { TaxProProvider } = require('../src/services/providers/taxpro');
const FinaggService = require('../src/services/finagg.service');
const FinaggMock = require('../src/services/finagg.mock');
const NoticeService = require('../src/services/notice.service');
const noticesController = require('../src/controllers/notices.controller');
const noticesRouter = require('../src/routes/notices.routes');
const Workspace = require('../src/models/Workspace');
const AuditLog = require('../src/models/AuditLog');
const {
  NOTICE_DATE_REGEX,
  NOTICE_REFID_REGEX,
  noticeListQuerySchema,
  noticeDetailsQuerySchema,
  noticeRefIdParamSchema
} = require('../src/utils/noticeValidation');

class MockHttpClient {
  constructor() {
    this.calls = [];
    this.handler = null;
  }

  setHandler(fn) {
    this.handler = fn;
  }

  async get(url, config = {}) {
    this.calls.push({ method: 'GET', url, config });
    if (this.handler) {
      return this.handler('GET', url, config, this.calls.length);
    }
    return { status: 200, data: { status_cd: '1', data: {} } };
  }

  async post(url, body, config = {}) {
    this.calls.push({ method: 'POST', url, body, config });
    if (this.handler) {
      return this.handler('POST', url, config, this.calls.length);
    }
    return { status: 200, data: { status_cd: '1', data: {} } };
  }
}

async function runProviderAndValidationTests() {
  console.log('--- Running TaxPro Notice API v1.0 Provider & Validation Tests ---');
  const fakeClient = new MockHttpClient();
  const provider = new TaxProProvider({
    httpClient: fakeClient,
    aspid: 'TEST_ASPID',
    password: 'TEST_PASSWORD',
    apiProfile: 'legacy'
  });

  const gstin = '27AAAAA0000A1Z5';
  const username = 'testuser';
  const token = 'TEST_GST_TOKEN';

  // Confirm legacy notice block-ledger helper remains removed while GSTR-3B / Ledger v0.3 & v2.0 helpers exist
  assert.equal(provider.getItcBlockTransactions, undefined);
  assert.equal(typeof provider.getItcLedgerDetails, 'function');
  assert.equal(typeof provider.getCashLedgerDetails, 'function');
  assert.equal(typeof provider.getCashItcBalance, 'function');
  assert.equal(typeof provider.getLiabilityLedgerDetails, 'function');
  console.log('✓ 1. Legacy ITC-block notice method removed; shared GSTR-3B Ledger v0.3/v2.0 methods intact');

  // NOTCELIST without date
  fakeClient.setHandler(() => ({
    status: 200,
    data: {
      status_cd: '1',
      data: {
        noticelist: [
          {
            refid: 'ZD271126000123A',
            ntcnum: 'SCN/2026/001',
            form_typ: 'DRC-01',
            ntc_dt: '15-11-2026',
            status: 'Pending Reply'
          }
        ]
      }
    }
  }));

  const listRes = await provider.getNoticeList(gstin, { username, token });
  assert.equal(listRes.success, true);
  assert.equal(listRes.data.noticelist.length, 1);
  const firstCall = fakeClient.calls[fakeClient.calls.length - 1];
  assert.equal(firstCall.method, 'GET');
  assert.equal(firstCall.url, '/taxpayerapi/v1.0/notices');
  assert.equal(firstCall.config.params.action, 'NOTCELIST');
  assert.equal(firstCall.config.params.gstin, gstin);
  assert.equal(firstCall.config.params.date, undefined, 'NOTCELIST must omit the optional date when no filter is supplied');
  assert.equal(firstCall.config.headers.username, username);
  assert.equal(firstCall.config.headers['auth-token'], token);
  assert.equal(provider._preferredNoticeCandidateLabel, 'table-v1-notices');

  // Verify GSP-session mode (/taxpayerapi/v1.0/notices) sends username in headers only
  const gspNoticeClient = new MockHttpClient();
  const gspNoticeProvider = new TaxProProvider({
    httpClient: gspNoticeClient,
    aspid: 'TEST_ASPID',
    password: 'TEST_PASSWORD',
    apiProfile: 'legacy',
    gspSession: {
      privateKeyPath: 'mock.pem',
      getHeaders: async () => ({ aspid: 'TEST_ASPID', 'asp-secret': 'ENC', 'session-id': 'SESS1', txn: 'TXN1' })
    }
  });
  gspNoticeClient.setHandler(() => ({ status: 200, data: { status_cd: '1', data: { noticelist: [] } } }));
  await gspNoticeProvider.getNoticeList(gstin, { username, token });
  assert.equal(gspNoticeClient.calls[0].config.params.username, undefined, 'GSP v1.0/notices sends username in headers only');
  assert.equal(gspNoticeClient.calls[0].config.params.gstin, undefined, 'GSP v1.0/notices sends gstin in headers only');
  assert.equal(gspNoticeClient.calls[0].config.headers.username, username);
  assert.equal(gspNoticeClient.calls[0].config.headers.gstin, gstin);
  console.log('✓ 2. TaxPro getNoticeList dispatches primary GET /taxpayerapi/v1.0/notices?action=NOTCELIST in 1 call');

  // NOTCELIST with optional DD-MM-YYYY date (normalized to DD/MM/YYYY in query params only, never leaked to headers)
  await provider.getNoticeList(gstin, { username, token, date: '15-11-2026' });
  const datedCall = fakeClient.calls[fakeClient.calls.length - 1];
  assert.equal(datedCall.config.params.action, 'NOTCELIST');
  assert.equal(datedCall.config.params.date, '15/11/2026');
  assert.equal(datedCall.config.headers.date, undefined, 'Notice date filter must stay in query params only');
  console.log('✓ 3. TaxPro getNoticeList forwards normalized DD/MM/YYYY date filter in query params only');

  // Invalid date rejected at provider and Joi schema levels
  await assert.rejects(
    () => provider.getNoticeList(gstin, { username, token, date: '2026-11-15' }),
    (err) => err.statusCode === 400
  );
  assert.ok(noticeListQuerySchema.validate({ date: '2026-11-15' }).error);
  assert.equal(noticeListQuerySchema.validate({ date: '15/11/2026', forceSync: 'true' }).error, undefined);
  assert.equal(noticeListQuerySchema.validate({}).error, undefined);
  console.log('✓ 4. Date validation rejects YYYY-MM-DD and allows DD-MM-YYYY or DD/MM/YYYY');

  // NOTCEDETAILS requires refid and uses preferred /taxpayerapi/v1.0/notices route directly
  fakeClient.setHandler(() => ({
    status: 200,
    data: {
      status_cd: '1',
      data: {
        refid: 'ZD271126000123A',
        ntcnum: 'SCN/2026/001',
        form_typ: 'DRC-01',
        documents: [
          { doc_nam: 'notice.pdf', ct: 'application/pdf', data: 'JVBERi0xLjQK' }
        ]
      }
    }
  }));

  const detailRes = await provider.getNoticeDetails(gstin, 'ZD271126000123A', { username, token });
  assert.equal(detailRes.success, true);
  assert.equal(detailRes.data.refid, 'ZD271126000123A');
  const detailCall = fakeClient.calls[fakeClient.calls.length - 1];
  assert.equal(detailCall.url, '/taxpayerapi/v1.0/notices');
  assert.equal(detailCall.config.params.action, 'NOTCEDETAILS');
  assert.equal(detailCall.config.params.refId, 'ZD271126000123A');
  assert.equal(detailCall.config.params.refid, undefined);

  await assert.rejects(
    () => provider.getNoticeDetails(gstin, '', { username, token }),
    (err) => err.statusCode === 400
  );
  assert.ok(noticeDetailsQuerySchema.validate({}).error);
  assert.ok(noticeDetailsQuerySchema.validate({ refid: 'BAD?REF' }).error);
  assert.equal(noticeDetailsQuerySchema.validate({ refid: 'ZD271126000123A' }).error, undefined);
  assert.equal(noticeRefIdParamSchema.validate({ refid: 'SCN-2026/01' }).error, undefined);
  assert.ok(NOTICE_DATE_REGEX.test('03-12-2026'));
  assert.ok(NOTICE_REFID_REGEX.test('ZD271126000123A'));
  console.log('✓ 5. TaxPro getNoticeDetails and Joi refid validation verified');

  // Safe fallback to /taxpayerapi/dec/v1.0/returns/notices (clean legacy headers) + candidate lock
  const fallbackClient = new MockHttpClient();
  const fallbackProvider = new TaxProProvider({
    httpClient: fallbackClient,
    aspid: 'TEST_ASPID',
    password: 'TEST_PASSWORD',
    apiProfile: 'legacy'
  });
  fallbackClient.setHandler((_method, url) => {
    if (url === '/taxpayerapi/v1.0/notices') {
      const err = new Error('Not Found');
      err.response = { status: 404, data: { error_cd: 'GEN4040', message: 'Not found' } };
      throw err;
    }
    return {
      status: 200,
      data: {
        status_cd: '1',
        data: { noticelist: [{ refid: 'FALLBACK_REF_1' }] }
      }
    };
  });

  const fallbackRes = await fallbackProvider.getNoticeList(gstin, { username, token });
  assert.equal(fallbackRes.success, true);
  assert.equal(fallbackRes.data.noticelist[0].refid, 'FALLBACK_REF_1');
  assert.equal(fallbackClient.calls.length, 2);
  assert.equal(fallbackClient.calls[0].url, '/taxpayerapi/v1.0/notices');
  assert.equal(fallbackClient.calls[1].url, '/taxpayerapi/dec/v1.0/returns/notices');
  assert.equal(fallbackClient.calls[1].config.headers['ip-usr'], undefined, 'Legacy fallback omits ip-usr header');
  assert.equal(fallbackClient.calls[1].config.headers.username, undefined, 'Legacy fallback omits username header');
  assert.equal(fallbackProvider._preferredNoticeCandidateLabel, 'dec-returns-primary');

  // Next call uses locked fallback candidate directly in 1 call (no wasted 404 retry)
  await fallbackProvider.getNoticeList(gstin, { username, token });
  assert.equal(fallbackClient.calls.length, 3);
  assert.equal(fallbackClient.calls[2].url, '/taxpayerapi/dec/v1.0/returns/notices');
  console.log('✓ 6. Safe GET route fallback (/v1.0/notices -> /dec/v1.0/returns/notices) & candidate lock verified');

  // NOTC_002 Invalid UserName or AuthToken maps to SESSION_EXPIRED (401) in 1 call;
  // explicit "No notice found" still maps to DATA_NOT_AVAILABLE (404).
  const callsBeforeNotc002Token = fakeClient.calls.length;
  fakeClient.setHandler(() => ({
    status: 200,
    data: { status_cd: '0', error: { error_cd: 'NOTC_002', message: 'Invalid UserName or AuthToken.' } }
  }));
  await assert.rejects(
    () => provider.getNoticeList(gstin, { username, token }),
    (err) => err.code === 'SESSION_EXPIRED' && err.errorCd === 'NOTC_002' && err.statusCode === 401
  );
  assert.equal(fakeClient.calls.slice(callsBeforeNotc002Token).length, 1);

  fakeClient.setHandler(() => ({
    status: 200,
    data: { status_cd: '0', error: { error_cd: 'NOTC_007', message: 'Invalid request parameters passed.' } }
  }));
  await assert.rejects(
    () => provider.getNoticeList(gstin, { username, token }),
    (err) => err.code === 'VALIDATION_ERROR' && err.errorCd === 'NOTC_007' && err.statusCode === 400
  );

  fakeClient.setHandler(() => ({
    status: 200,
    data: { status_cd: '0', error: { error_cd: 'NOTC_002', message: 'No notice found' } }
  }));
  await assert.rejects(
    () => provider.getNoticeList(gstin, { username, token }),
    (err) => err.code === 'DATA_NOT_AVAILABLE' && err.errorCd === 'NOTC_002' && err.statusCode === 404
  );

  fakeClient.setHandler(() => ({
    status: 200,
    data: { status_cd: '0', error: { error_cd: 'NOTC_010', message: 'No Records Found' } }
  }));
  await assert.rejects(
    () => provider.getNoticeList(gstin, { username, token }),
    (err) => err.code === 'DATA_NOT_AVAILABLE' && err.errorCd === 'NOTC_010' && err.statusCode === 404
  );

  fakeClient.setHandler(() => ({
    status: 200,
    data: { status_cd: '0', error: { error_cd: 'NOTC_011', message: 'Invalid Reference Id' } }
  }));
  await assert.rejects(
    () => provider.getNoticeDetails(gstin, 'BADREF', { username, token }),
    (err) => err.code === 'VALIDATION_ERROR' && err.errorCd === 'NOTC_011' && err.statusCode === 400
  );

  const callsBeforeBadReq = fakeClient.calls.length;
  fakeClient.setHandler(() => {
    const err = new Error('Bad Request');
    err.response = { status: 400, data: { error_cd: 'GSTNBadRequest', message: 'Upstream Server Error: Bad Request' } };
    throw err;
  });
  await assert.rejects(
    () => provider.getNoticeList(gstin, { username, token }),
    (err) => err.errorCd === 'GSTNBadRequest' && /Notice API/i.test(err.message) && !/return period is open/i.test(err.message)
  );
  assert.equal(
    fakeClient.calls.slice(callsBeforeBadReq).length,
    1,
    'Once /taxpayerapi/v1.0/notices is confirmed, GSTNBadRequest must not waste calls on dead /dec/ paths'
  );

  // Never retry fallback candidates on AUTH4033 session errors
  const freshAuthClient = new MockHttpClient();
  const freshAuthProvider = new TaxProProvider({
    httpClient: freshAuthClient,
    aspid: 'TEST_ASPID',
    password: 'TEST_PASSWORD',
    apiProfile: 'legacy'
  });
  freshAuthClient.setHandler(() => {
    const err = new Error('Unauthorized');
    err.response = { status: 401, data: { error_cd: 'AUTH4033', message: 'Invalid Session' } };
    throw err;
  });
  await assert.rejects(
    () => freshAuthProvider.getNoticeList(gstin, { username, token }),
    (err) => err.statusCode === 401 && err.code === 'SESSION_EXPIRED'
  );
  assert.equal(freshAuthClient.calls.length, 1);
  console.log('✓ 6b. NOTC_002 mapping, single-call preferred GSTNBadRequest guard, and AUTH4033 non-retry verified');

  // FinaggMock sanity checks
  const mockList = await FinaggMock.getNoticeList(gstin, {});
  assert.equal(mockList.success, true);
  assert.ok(Array.isArray(mockList.data.notices) && mockList.data.notices.length > 0);
  const firstMockRef = mockList.data.notices[0].refid;
  const mockDetail = await FinaggMock.getNoticeDetails(gstin, firstMockRef, {});
  assert.equal(mockDetail.success, true);
  assert.equal(mockDetail.data.refid, firstMockRef);
  console.log('✓ 7. FinaggMock getNoticeList & getNoticeDetails verified');
}

async function runServiceAndControllerTests() {
  console.log('--- Running NoticeService, Caching & Controller Tests ---');
  const originalEnv = process.env.NODE_ENV;
  const origGetProviderNameSafe = FinaggService.getProviderNameSafe;
  const origGetNoticeList = FinaggService.getNoticeList;
  const origGetNoticeDetails = FinaggService.getNoticeDetails;
  const origWsFindById = Workspace.findById;
  const origAuditCreate = AuditLog.create;

  try {
    const gstin = '27AAAAA0000A1Z5';
    const wsId = new mongoose.Types.ObjectId();

    NoticeService.clearCache();
    FinaggService.getProviderNameSafe = () => 'taxpro';

    // Disconnected OTP session (passive read -> portalConnected: false, forceSync -> 401)
    let providerCalls = 0;
    FinaggService.getNoticeList = async () => {
      providerCalls += 1;
      return { data: { noticelist: [] } };
    };

    const disconnected = await NoticeService.getNoticeList(gstin, {});
    assert.equal(disconnected.portalConnected, false);
    assert.equal(disconnected.total, 0);
    assert.deepEqual(disconnected.notices, []);
    assert.equal(providerCalls, 0);

    await assert.rejects(
      () => NoticeService.getNoticeList(gstin, { forceSync: true }),
      (err) => err.statusCode === 401 && err.code === 'SESSION_EXPIRED'
    );
    await assert.rejects(
      () => NoticeService.getNoticeDetails(gstin, 'NTC001', {}),
      (err) => err.statusCode === 401 && err.code === 'SESSION_EXPIRED'
    );
    console.log('✓ 8. Disconnected OTP session handled gracefully (passive 200 vs forceSync/details 401)');

    // Unspecified date uses one unfiltered portal request and keeps results scoped to the GSTIN.
    NoticeService.clearCache();
    const listRequests = [];
    FinaggService.getNoticeList = async (_gstin, opts) => {
      listRequests.push(opts);
      return {
        data: {
          noticelist: [
            { refid: 'WINDOW_SHARED', gstin, status: 'Open' },
            { refid: 'WINDOW_UNIQUE', gstin, status: 'Pending' },
            { refid: 'OTHER_TAXPAYER', gstin: '29BBBBB1111B1Z2' }
          ]
        }
      };
    };

    const dateIndependentList = await NoticeService.getNoticeList(gstin, { token: 'OTP_TOK' });
    assert.equal(listRequests.length, 1, 'Unfiltered NOTCELIST should require exactly one provider call');
    assert.equal(listRequests[0].date, undefined, 'Optional date must be omitted for an unfiltered request');
    assert.equal(dateIndependentList.date, null);
    assert.deepEqual(
      dateIndependentList.notices.map((notice) => notice.refid).sort(),
      ['WINDOW_SHARED', 'WINDOW_UNIQUE']
    );
    assert.ok(dateIndependentList.notices.every((notice) => notice.gstin === gstin));
    console.log('✓ 9. Missing date uses one unfiltered NOTCELIST request and scopes results to the active GSTIN');

    // Enable TTL cache & in-flight dedup tests outside NODE_ENV=test
    process.env.NODE_ENV = 'development';
    NoticeService.clearCache();

    // TaxPro's NOTC_010 no-record response is an empty list, not a failed date scan.
    let noDataCalls = 0;
    FinaggService.getNoticeList = async (_g, opts) => {
      noDataCalls += 1;
      assert.equal(opts.date, undefined);
      const err = new Error('No Records Found');
      err.code = 'DATA_NOT_AVAILABLE';
      err.errorCd = 'NOTC_010';
      throw err;
    };

    const noDataList = await NoticeService.getNoticeList(gstin, {
      token: 'OTP_TOK',
      forceSync: true
    });
    assert.equal(noDataList.total, 0);
    assert.ok(noDataList.emptyMessage);
    assert.equal(noDataCalls, 1, 'NOTC_010 should not trigger per-date retries');
    console.log('✓ 9a. NOTC_010 is normalized as an empty result without retries');

    NoticeService.clearCache();
    let listCalls = 0;
    FinaggService.getNoticeList = async (_g, opts) => {
      listCalls += 1;
      return {
        data: {
          ntc_dtls: [
            {
              ref_id: 'REF999',
              ntc_no: 'ASMT10/2026/09',
              arn: 'ARN2711260009',
              notice_type: 'ASMT-10',
              sec: 'Section 61',
              ret_period: '102026',
              issue_dt: opts.date || '01-12-2026',
              due_dt: '31-12-2026',
              sts: 'Open',
              ntc_desc: 'Return scrutiny notice'
            }
          ]
        }
      };
    };

    const listDate = '01/12/2026';
    const first = await NoticeService.getNoticeList(gstin, { token: 'OTP_TOK', date: listDate });
    assert.equal(first.portalConnected, true);
    assert.equal(first.cached, false);
    assert.equal(first.total, 1);
    assert.equal(first.notices[0].refid, 'REF999');
    assert.equal(first.notices[0].formType, 'ASMT-10');
    assert.equal(first.notices[0].section, 'Section 61');

    const second = await NoticeService.getNoticeList(gstin, { token: 'OTP_TOK', date: listDate });
    assert.equal(second.cached, true);
    assert.equal(listCalls, 1, 'Second read within TTL should hit NoticeService cache');

    const synced = await NoticeService.getNoticeList(gstin, { token: 'OTP_TOK', date: listDate, forceSync: true });
    assert.equal(synced.cached, false);
    assert.equal(listCalls, 2, 'forceSync=true should bypass TTL cache');

    // Direct array & GSTN/Postman camelCase fields (refId, noticeType, dateOfIssue, dateOfRespond, moduleCd, alertCd)
    NoticeService.clearCache();
    FinaggService.getNoticeList = async () => ({
      data: [
        {
          refId: 'ZA2005190002553',
          arn: 'AD070418000025L',
          moduleCd: 'IETCS',
          alertCd: 'IETCS_NOTCE_NOTSCN',
          noticeType: 'Show Cause Notice - ASMT-10',
          dateOfIssue: '20/01/2024',
          dateOfRespond: '12/02/2024',
          status: 'Pending'
        }
      ]
    });
    const camelRes = await NoticeService.getNoticeList(gstin, { token: 'OTP_TOK', date: '20/01/2024' });
    assert.equal(camelRes.total, 1);
    assert.equal(camelRes.notices[0].refid, 'ZA2005190002553');
    assert.equal(camelRes.notices[0].formType, 'Show Cause Notice - ASMT-10');
    assert.equal(camelRes.notices[0].issueDate, '20/01/2024');
    assert.equal(camelRes.notices[0].dueDate, '12/02/2024');
    assert.equal(camelRes.notices[0].moduleCode, 'IETCS');
    assert.equal(camelRes.notices[0].alertCode, 'IETCS_NOTCE_NOTSCN');

    // Empty-state resilience & caching (e.g. NOTC_002 / DATA_NOT_AVAILABLE)
    let emptyCalls = 0;
    FinaggService.getNoticeList = async () => {
      emptyCalls += 1;
      const err = new Error('No notices found for GSTIN');
      err.code = 'DATA_NOT_AVAILABLE';
      throw err;
    };
    const emptyRes = await NoticeService.getNoticeList(gstin, { token: 'OTP_TOK', date: listDate, forceSync: true });
    assert.equal(emptyRes.portalConnected, true);
    assert.equal(emptyRes.total, 0);
    assert.deepEqual(emptyRes.notices, []);
    assert.ok(emptyRes.emptyMessage);
    assert.equal(emptyCalls, 1);

    const cachedEmptyRes = await NoticeService.getNoticeList(gstin, { token: 'OTP_TOK', date: listDate });
    assert.equal(cachedEmptyRes.cached, true);
    assert.equal(cachedEmptyRes.total, 0);
    assert.equal(emptyCalls, 1, 'Empty NOTCELIST responses must also hit TTL cache');

    // Error cooldown cache prevents burst retries within 60s unless forceSync=true
    NoticeService.clearCache();
    let errCalls = 0;
    FinaggService.getNoticeList = async () => {
      errCalls += 1;
      const err = new Error('Upstream bad request');
      err.statusCode = 400;
      err.code = 'VALIDATION_ERROR';
      throw err;
    };
    await assert.rejects(() => NoticeService.getNoticeList(gstin, { token: 'OTP_TOK', date: listDate }), /Upstream bad request/);
    await assert.rejects(() => NoticeService.getNoticeList(gstin, { token: 'OTP_TOK', date: listDate }), /Upstream bad request/);
    assert.equal(errCalls, 1, 'Repeated passive calls during error cooldown must not hit TaxPro again');
    await assert.rejects(() => NoticeService.getNoticeList(gstin, { token: 'OTP_TOK', date: listDate, forceSync: true }), /Upstream bad request/);
    assert.equal(errCalls, 2, 'Explicit forceSync=true bypasses error cooldown');

    // Detail caching & normalization + Base64 doc extraction
    let detailCalls = 0;
    FinaggService.getNoticeDetails = async (_g, refid) => {
      detailCalls += 1;
      return {
        data: {
          notice: {
            refid,
            ntcnum: 'ASMT10/2026/09',
            desc: 'ITC mismatch explanation required',
            dem_dtls: { igst: 5000, cgst: 0, sgst: 0 },
            doc_dtls: [
              { doc_nam: 'ASMT10.pdf', ct: 'application/pdf', data: 'JVBERi0xLjQK', doc_id: 'DOC1' }
            ]
          }
        }
      };
    };

    const det1 = await NoticeService.getNoticeDetails(gstin, 'REF999', { token: 'OTP_TOK' });
    assert.equal(det1.cached, false);
    assert.equal(det1.notice.refid, 'REF999');
    assert.equal(det1.notice.documents.length, 1);
    assert.equal(det1.notice.documents[0].doc_nam, 'ASMT10.pdf');
    assert.deepEqual(det1.notice.demand, { igst: 5000, cgst: 0, sgst: 0 });

    const det2 = await NoticeService.getNoticeDetails(gstin, 'REF999', { token: 'OTP_TOK' });
    assert.equal(det2.cached, true);
    assert.equal(detailCalls, 1);
    console.log('✓ 9. NoticeService normalization, TTL caching, forceSync & empty-state verified');

    // Controller + AuditLog + Workspace GSTIN fallback checks
    const auditLogs = [];
    Workspace.findById = () => ({
      select() { return this; },
      sort() { return this; },
      lean: async () => ({ _id: wsId, gstin })
    });
    AuditLog.create = async (entry) => {
      auditLogs.push(entry);
      return entry;
    };

    FinaggService.getNoticeList = async () => ({
      data: { noticelist: [{ refid: 'CTRL_REF_1', status: 'Open' }] }
    });

    const mockRes = () => {
      const out = { statusCode: 200, body: null };
      return {
        out,
        res: {
          status(code) {
            out.statusCode = code;
            return this;
          },
          json(payload) {
            out.body = payload;
            return out;
          }
        }
      };
    };

    const listHttp = mockRes();
    let listNextErr = null;
    await noticesController.getNoticeList(
      {
        workspaceId: wsId,
        gstToken: 'OTP_TOK',
        username: 'testuser',
        query: { forceSync: 'true' },
        ip: '127.0.0.1'
      },
      listHttp.res,
      (e) => {
        listNextErr = e;
      }
    );
    assert.equal(listNextErr, null);
    assert.equal(listHttp.out.statusCode, 200);
    assert.equal(listHttp.out.body.success, true);
    assert.equal(listHttp.out.body.notices[0].refid, 'CTRL_REF_1');

    const detHttp = mockRes();
    let detNextErr = null;
    await noticesController.getNoticeDetails(
      {
        workspaceId: wsId,
        gstToken: 'OTP_TOK',
        username: 'testuser',
        params: { refid: 'REF999' },
        query: {},
        ip: '127.0.0.1'
      },
      detHttp.res,
      (e) => {
        detNextErr = e;
      }
    );
    assert.equal(detNextErr, null);
    assert.equal(detHttp.out.statusCode, 200);
    assert.equal(detHttp.out.body.success, true);
    assert.equal(detHttp.out.body.refid, 'REF999');

    assert.equal(auditLogs.length, 2);
    assert.equal(auditLogs[0].action, 'NOTICE_LIST_FETCH');
    assert.equal(auditLogs[1].action, 'NOTICE_DETAILS_FETCH');

    // Controller clears stale token & returns portalConnected: false on passive SESSION_EXPIRED
    NoticeService.clearCache();
    FinaggService.getNoticeList = async () => {
      const err = new Error('GST Portal rejected the saved Username or AuthToken (NOTC_002).');
      err.code = 'SESSION_EXPIRED';
      err.statusCode = 401;
      throw err;
    };
    const passiveExpiredHttp = mockRes();
    let passiveExpiredErr = null;
    const staleSessionObj = { gstTokenEnc: 'OLD_STALE_TOKEN_ENC' };
    await noticesController.getNoticeList(
      {
        workspaceId: wsId,
        gstToken: 'OLD_STALE_TOKEN',
        session: staleSessionObj,
        username: 'testuser',
        query: {},
        ip: '127.0.0.1'
      },
      passiveExpiredHttp.res,
      (e) => {
        passiveExpiredErr = e;
      }
    );
    assert.equal(passiveExpiredErr, null);
    assert.equal(passiveExpiredHttp.out.statusCode, 200);
    assert.equal(passiveExpiredHttp.out.body.portalConnected, false);
    assert.ok(passiveExpiredHttp.out.body.sessionExpiredMessage);
    assert.equal(staleSessionObj.gstTokenEnc, null);

    // Explicit forceSync still surfaces SESSION_EXPIRED (401)
    let forcedExpiredErr = null;
    await noticesController.getNoticeList(
      {
        workspaceId: wsId,
        gstToken: 'OLD_STALE_TOKEN',
        session: { gstTokenEnc: 'OLD_STALE_TOKEN_ENC' },
        username: 'testuser',
        query: { forceSync: 'true' },
        ip: '127.0.0.1'
      },
      mockRes().res,
      (e) => {
        forcedExpiredErr = e;
      }
    );
    assert.equal(forcedExpiredErr?.code, 'SESSION_EXPIRED');

    // Router endpoints verified
    const mountedPaths = noticesRouter.stack
      .filter((layer) => layer.route)
      .map((layer) => layer.route.path);
    assert.ok(mountedPaths.includes('/'));
    assert.ok(mountedPaths.includes('/list'));
    assert.ok(mountedPaths.includes('/details'));
    assert.ok(mountedPaths.includes('/:refid'));
    console.log('✓ 10. Controller Workspace GSTIN fallback, AuditLog & Router paths verified');
  } finally {
    process.env.NODE_ENV = originalEnv;
    NoticeService.clearCache();
    FinaggService.getProviderNameSafe = origGetProviderNameSafe;
    FinaggService.getNoticeList = origGetNoticeList;
    FinaggService.getNoticeDetails = origGetNoticeDetails;
    Workspace.findById = origWsFindById;
    AuditLog.create = origAuditCreate;
  }
}

async function main() {
  await runProviderAndValidationTests();
  await runServiceAndControllerTests();
  console.log('\nAll Notice API v1.0 (NOTCELIST & NOTCEDETAILS) tests passed.');
}

main().catch((err) => {
  console.error('Notice Module test failed:', err);
  process.exit(1);
});
