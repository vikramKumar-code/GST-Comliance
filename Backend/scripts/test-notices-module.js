'use strict';

process.env.NODE_ENV = 'test';
process.env.USE_MOCK = 'true';
process.env.PROVIDER = 'mock';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { TaxProProvider } = require('../src/services/providers/taxpro');
const NoticeService = require('../src/services/notice.service');
const noticesController = require('../src/controllers/notices.controller');
const userAuthController = require('../src/controllers/userAuth.controller');
const { JWT_SECRET } = require('../src/config/env');
const Bill = require('../src/models/Bill');
const Invoice = require('../src/models/Invoice');
const Return = require('../src/models/Return');
const Workspace = require('../src/models/Workspace');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const AuditLog = require('../src/models/AuditLog');
const DepartmentNotice = require('../src/models/DepartmentNotice');
const portalParser = require('../../Extension/portal-parser');
const {
  departmentNoticeCreateSchema,
  departmentNoticeUpdateSchema,
  departmentNoticePortalImportSchema,
  itcBlockQuerySchema
} = require('../src/utils/noticeValidation');

class MockHttpClient {
  constructor() {
    this.calls = [];
    this.handler = null;
  }
  setHandler(fn) {
    this.handler = fn;
  }
  async get(url, config) {
    this.calls.push({ method: 'GET', url, config });
    return this.handler(url, config);
  }
  async post(url, data, config) {
    this.calls.push({ method: 'POST', url, data, config });
    return this.handler(url, { ...config, body: data });
  }
}

function makeQuery(rowsPromise) {
  const q = {
    _select: null,
    select(spec) {
      this._select = spec;
      return q;
    },
    sort() {
      return q;
    },
    async lean() {
      const rows = await rowsPromise();
      if (this._select === '-attachments.data' && Array.isArray(rows)) {
        return rows.map((row) => ({
          ...row,
          attachments: (row.attachments || []).map(({ data, ...rest }) => rest)
        }));
      }
      return rows;
    },
    then(resolve, reject) {
      return q.lean().then(resolve, reject);
    }
  };
  return q;
}

function makeSingleQuery(rowPromise) {
  return {
    select() {
      return this;
    },
    async lean() {
      return rowPromise();
    },
    then(resolve, reject) {
      return rowPromise().then(resolve, reject);
    }
  };
}

function installInMemoryModelMocks(ws1, gstin) {
  const bills = [];
  const invoices = [];
  const deptDocs = [];

  Workspace.findById = () => makeSingleQuery(async () => ({
    _id: ws1,
    name: 'Client Alpha',
    gstin,
    gstPortalCredentials: { username: 'alpha_ca' },
    status: 'ACTIVE'
  }));
  Workspace.find = () => makeQuery(async () => ([
    { _id: ws1, name: 'Client Alpha', gstin, gstPortalCredentials: { username: 'alpha_ca' }, status: 'ACTIVE' }
  ]));
  WorkspaceMember.find = () => makeQuery(async () => ([{ workspaceId: ws1, status: 'ACTIVE' }]));
  AuditLog.create = async () => ({});

  Bill.find = (q = {}) =>
    makeQuery(async () =>
      bills.filter((b) => String(b.workspaceId) === String(q.workspaceId))
    );
  Invoice.find = () => makeQuery(async () => invoices);
  Return.findOne = () => makeSingleQuery(async () => null);

  DepartmentNotice.find = (q = {}) =>
    makeQuery(async () =>
      deptDocs
        .filter((d) => String(d.workspaceId) === String(q.workspaceId))
        .map((d) => ({ ...d }))
    );

  DepartmentNotice.create = async (payload) => {
    const record = { ...payload, _id: new mongoose.Types.ObjectId(), createdAt: new Date() };
    deptDocs.push(record);
    return {
      ...record,
      toObject: () => ({ ...record })
    };
  };

  DepartmentNotice.findOne = (q = {}) =>
    makeSingleQuery(async () => {
      const found = deptDocs.find((d) => {
        if (String(d.workspaceId) !== String(q.workspaceId)) return false;
        if (q._id !== undefined) return String(d._id) === String(q._id);
        if (q.noticeNumber !== undefined) {
          const re = q.noticeNumber.$regex;
          if (re instanceof RegExp) return re.test(String(d.noticeNumber || ''));
          return String(d.noticeNumber || '').toLowerCase() === String(q.noticeNumber).toLowerCase();
        }
        return false;
      });
      if (!found) return null;
      found.save = async () => found;
      found.toObject = () => {
        const { save, toObject, ...rest } = found;
        return { ...rest };
      };
      return found;
    });

  DepartmentNotice.findOneAndDelete = (q = {}) =>
    makeSingleQuery(async () => {
      const idx = deptDocs.findIndex(
        (d) => String(d._id) === String(q._id) && String(d.workspaceId) === String(q.workspaceId)
      );
      if (idx === -1) return null;
      const [removed] = deptDocs.splice(idx, 1);
      return removed;
    });
}

async function runUnitContracts() {
  console.log('--- Running CA Notice Risk, Ledger & Validation Contract Tests ---');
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

  // 1. Live Rule 86A ITC Block Ledger endpoint
  fakeClient.setHandler(() => ({
    status: 200,
    data: {
      status_cd: '1',
      data: {
        itcBlockDtls: [{ ref_no: 'BLK001', action: 'BLOCK', igst: 1200 }]
      }
    }
  }));
  const blkRes = await provider.getItcBlockTransactions(gstin, {
    username,
    token,
    fr_dt: '01-02-2026',
    to_dt: '27-11-2026'
  });
  assert.equal(blkRes.success, true);
  assert.equal(blkRes.data.itcBlockDtls[0].ref_no, 'BLK001');
  const blkCall = fakeClient.calls[fakeClient.calls.length - 1];
  assert.equal(blkCall.method, 'GET');
  assert.equal(blkCall.url, '/taxpayerapi/dec/v1.0/ledgers');
  assert.equal(blkCall.config.params.action, 'GETITCBLOCKTRANDETLS');
  console.log('✓ 1. TaxPro getItcBlockTransactions hits v1.0/ledgers?action=GETITCBLOCKTRANDETLS');

  // 2. ITC & Cash Ledger endpoints
  fakeClient.setHandler(() => ({ status: 200, data: { status_cd: '1', data: { tr: [] } } }));
  await provider.getItcLedgerDetails(gstin, { username, token, fr_dt: '01-10-2026', to_dt: '27-11-2026' });
  assert.equal(fakeClient.calls[fakeClient.calls.length - 1].url, '/taxpayerapi/dec/v0.3/ledgers');
  assert.equal(fakeClient.calls[fakeClient.calls.length - 1].config.params.action, 'ITC');

  await provider.getCashLedgerDetails(gstin, { username, token, fr_dt: '01-10-2026', to_dt: '27-11-2026' });
  assert.equal(fakeClient.calls[fakeClient.calls.length - 1].url, '/taxpayerapi/dec/v0.3/ledgers');
  assert.equal(fakeClient.calls[fakeClient.calls.length - 1].config.params.action, 'CASH');
  console.log('✓ 2. TaxPro ITC & Cash Ledger endpoints dispatch cleanly');

  // 3. Date format validation
  await assert.rejects(
    () => provider.getItcBlockTransactions(gstin, { username, token, fr_dt: '2026-02-01' }),
    (err) => err.statusCode === 400
  );
  assert.ok(itcBlockQuerySchema.validate({ fr_dt: '2026-02-01' }).error);

  const { error: deptErr } = departmentNoticeCreateSchema.validate({
    noticeNumber: 'ZA271126000088A',
    formType: 'ASMT-10',
    subject: 'GSTR-3B vs GSTR-2B Variance',
    demandBreakdown: { tax: 1000, interest: 100, penalty: 0, fee: 0 }
  });
  assert.equal(deptErr, undefined);
  assert.ok(departmentNoticeUpdateSchema.validate({ status: 'REPLIED' }).error === undefined);
  console.log('✓ 3. Validation schemas enforce date & notice rules cleanly');
}

async function runServiceAndControllerTests() {
  console.log('--- Running NoticeService & Controller Integration Tests ---');
  const ws1 = new mongoose.Types.ObjectId();
  const ws2 = new mongoose.Types.ObjectId();
  const gstin = '27AAAAA0000A1Z5';
  const period = '102026';

  installInMemoryModelMocks(ws1, gstin);

  const mockRes = () => {
    const out = { statusCode: 200, body: null };
    return {
      status(code) {
        out.statusCode = code;
        return this;
      },
      json(payload) {
        out.body = payload;
        return out;
      },
      out
    };
  };

  // 1. Officer Notice CRUD + PDF attachment + tenant isolation
  const samplePdfBase64 = Buffer.from('%PDF-1.4\n%%EOF\n', 'utf8').toString('base64');
  const createRes = mockRes();
  await noticesController.createDepartmentNotice(
    {
      workspaceId: ws1,
      gstin,
      userId: new mongoose.Types.ObjectId(),
      body: {
        noticeNumber: 'ZA271126000088A',
        formType: 'ASMT-10',
        section: 'Section 61',
        period,
        subject: 'GSTR-3B vs GSTR-2B ITC Variance',
        demandBreakdown: { tax: 12000, interest: 1500, penalty: 0, fee: 0 },
        attachments: [{ doc_nam: 'asmt10.pdf', ct: 'application/pdf', data: samplePdfBase64, role: 'NOTICE' }]
      }
    },
    createRes,
    (err) => { throw err; }
  );
  assert.equal(createRes.out.statusCode, 201);
  const dept = createRes.out.body.notice;
  assert.equal(dept.demandBreakdown.total, 13500);
  assert.equal(dept.attachments[0].hasData, true);

  const listDept = await NoticeService.listDepartmentNotices(ws1, gstin);
  assert.equal(listDept.length, 1);
  assert.equal(listDept[0].attachments[0].data, undefined, 'List endpoint must exclude heavy base64 data');

  const ws2Dept = await NoticeService.listDepartmentNotices(ws2, gstin);
  assert.equal(ws2Dept.length, 0, 'Workspace isolation must hide ws1 notices from ws2');

  const att = await NoticeService.getDepartmentAttachment(ws1, dept._id, 0);
  assert.equal(att.doc_nam, 'asmt10.pdf');
  assert.equal(att.data, samplePdfBase64);

  const updatedDept = await NoticeService.updateDepartmentNotice(ws1, dept._id, {
    status: 'REPLIED',
    replyFormType: 'ASMT-11',
    replyArn: 'ARN99887766',
    replyDraft: 'Invoices reported by supplier in subsequent month.'
  });
  assert.equal(updatedDept.status, 'REPLIED');

  // 2. Overview + Live Risk Check (8 probes) + Ledger TAX
  const ovRes = mockRes();
  await noticesController.getOverview(
    {
      workspaceId: ws1,
      gstin,
      gstToken: 'MOCK_TOKEN',
      username: 'tester',
      query: { period }
    },
    ovRes,
    (err) => { throw err; }
  );
  assert.equal(ovRes.out.statusCode, 200);
  assert.equal(ovRes.out.body.success, true);
  assert.ok(ovRes.out.body.itcBlockStatus.checked);
  assert.equal(ovRes.out.body.deptSummary.replied, 1);

  const taxLedgerRes = await NoticeService.getLedgerDetails('TAX', gstin, {
    period,
    token: 'MOCK_TOKEN',
    username: 'tester'
  });
  assert.equal(taxLedgerRes.success, true);

  const liveRes = mockRes();
  await noticesController.runLiveRiskCheck(
    {
      workspaceId: ws1,
      gstin,
      gstToken: 'MOCK_TOKEN',
      username: 'tester',
      body: { period, fr_dt: '01-10-2026', to_dt: '27-11-2026' }
    },
    liveRes,
    (err) => { throw err; }
  );
  assert.equal(liveRes.out.statusCode, 200);
  assert.equal(liveRes.out.body.probes.length, 8);
  assert.ok(liveRes.out.body.probes.every((p) => p.ok === true));

  await NoticeService.deleteDepartmentNotice(ws1, dept._id);

  // 3. Portal Chrome Extension Bulk Upsert + Extension Pairing Token
  const importRes1 = mockRes();
  await noticesController.importPortalNotices(
    {
      workspaceId: ws1,
      gstin,
      userId: new mongoose.Types.ObjectId(),
      body: {
        notices: [
          {
            noticeNumber: 'ZA271126000901A',
            arn: 'AD271126000111B',
            formType: 'ASMT-10',
            issueDate: '2026-11-10T00:00:00.000Z',
            dueDate: '2026-12-10T00:00:00.000Z',
            subject: 'Scrutiny mismatch GSTR-3B vs 2B',
            source: 'PORTAL_EXTENSION'
          },
          {
            noticeNumber: 'ZD271126000902C',
            formType: 'DRC-01C',
            subject: 'Rule 88D ITC discrepancy intimation',
            source: 'PORTAL_EXTENSION'
          }
        ]
      }
    },
    importRes1,
    (err) => { throw err; }
  );
  assert.equal(importRes1.out.statusCode, 200);
  assert.equal(importRes1.out.body.created, 2);
  assert.equal(importRes1.out.body.updated, 0);

  const firstImported = importRes1.out.body.notices.find((n) => n.noticeNumber === 'ZA271126000901A');
  await NoticeService.updateDepartmentNotice(ws1, firstImported._id, {
    status: 'REPLIED',
    replyFormType: 'ASMT-11',
    replyArn: 'AR271126000555Z',
    replyDraft: 'Legal submission preserved across re-sync'
  });

  // Re-import case-insensitively + duplicate row inside payload
  const importRes2 = await NoticeService.importPortalNotices(ws1, gstin, null, [
    {
      noticeNumber: 'za271126000901a',
      formType: 'ASMT-10',
      subject: 'Scrutiny mismatch GSTR-3B vs 2B',
      section: 'Section 61'
    },
    {
      noticeNumber: 'ZA271126000901A',
      formType: 'ASMT-10',
      subject: 'Duplicate inside batch'
    },
    {
      noticeNumber: 'ZD271126000902C',
      formType: 'DRC-01C',
      subject: 'Rule 88D ITC discrepancy intimation'
    }
  ]);
  assert.equal(importRes2.created, 0);
  assert.equal(importRes2.updated, 2);
  assert.equal(importRes2.skipped, 1);

  const preserved = importRes2.notices.find((n) => n.noticeNumber === 'ZA271126000901A');
  assert.equal(preserved.status, 'REPLIED', 'Re-sync must never overwrite REPLIED status');
  assert.equal(preserved.replyArn, 'AR271126000555Z');
  assert.equal(preserved.replyDraft, 'Legal submission preserved across re-sync');
  assert.equal(preserved.section, 'Section 61');

  const extTokRes = mockRes();
  await userAuthController.getExtensionToken(
    {
      session: { _id: new mongoose.Types.ObjectId(), expiresAt: new Date(Date.now() + 3600 * 1000) },
      user: { _id: new mongoose.Types.ObjectId(), name: 'CA Partner', email: 'ca@firm.in' },
      userId: new mongoose.Types.ObjectId(),
      workspaceId: ws1,
      gstin
    },
    extTokRes,
    (err) => { throw err; }
  );
  assert.equal(extTokRes.out.statusCode, 200);
  const verifiedJwt = jwt.verify(extTokRes.out.body.token, JWT_SECRET);
  assert.equal(verifiedJwt.scope, 'chrome_extension');
  assert.equal(extTokRes.out.body.workspaces[0].gstPortalUsername, 'alpha_ca');

  // 4. Chrome Extension Manifest, Icon Assets & Portal Parser Contract Check
  const extDir = path.resolve(__dirname, '../../Extension');
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  for (const rel of [
    manifest.background.service_worker,
    manifest.action.default_popup,
    ...Object.values(manifest.icons),
    ...manifest.content_scripts.flatMap((c) => [...c.js, ...c.css])
  ]) {
    assert.ok(fs.existsSync(path.join(extDir, rel)), `Missing Extension asset: ${rel}`);
  }

  assert.equal(portalParser.normalizeFormType('FORM GST ASMT-10'), 'ASMT-10');
  assert.equal(portalParser.normalizeFormType('Rule 88D Intimation DRC-01C'), 'DRC-01C');
  assert.equal(portalParser.parsePortalDate('27/11/2026'), '2026-11-27T00:00:00.000Z');
  assert.equal(portalParser.parsePortalDate('31/02/2026'), null);
  assert.equal(portalParser.extractGstinFromText('Welcome GSTIN: 27AAAAA0000A1Z5'), '27AAAAA0000A1Z5');
  assert.equal(portalParser.extractArnOrRef('Submitted Ref No ZA271126000123A'), 'ZA271126000123A');

  const fakeCell = (txt) => ({ textContent: txt });
  const mockPortalDoc = {
    querySelectorAll(selector) {
      if (selector !== 'table') return [];
      return [
        {
          querySelectorAll(sub) {
            if (sub === 'thead tr:first-child th, thead tr:first-child td') {
              return [
                fakeCell('Reference Number (RFN)'),
                fakeCell('Notice Type'),
                fakeCell('Date of Issue'),
                fakeCell('Due Date of Reply'),
                fakeCell('Description')
              ];
            }
            if (sub === 'tbody tr' || sub === 'tr') {
              return [
                {
                  textContent: 'ZA271126000777B ASMT-10 15/11/2026 15/12/2026 Scrutiny u/s 61 ITC diff',
                  querySelectorAll: () => [
                    fakeCell('ZA271126000777B'),
                    fakeCell('FORM GST ASMT-10'),
                    fakeCell('15/11/2026'),
                    fakeCell('15/12/2026'),
                    fakeCell('Scrutiny u/s 61 ITC diff')
                  ]
                }
              ];
            }
            return [];
          }
        }
      ];
    }
  };
  const parsedRows = portalParser.scrapeNoticeRowsFromDocument(mockPortalDoc);
  assert.equal(parsedRows.length, 1);
  const { error: parsedSchemaErr } = departmentNoticePortalImportSchema.validate({ notices: parsedRows });
  assert.equal(parsedSchemaErr, undefined, 'Scraped portal payload must match backend Joi schema 100%');

  console.log('✓ 4. Officer Notices CRUD, Portal Extension Upsert, Auth Pairing & Parser Contract verified');
}

async function main() {
  await runUnitContracts();
  await runServiceAndControllerTests();
  console.log('\n✅ All CA Notice Risk & Compliance tests passed.');
}

main().catch((err) => {
  console.error('Notice Module test failed:', err);
  process.exit(1);
});
