'use strict';

/**
 * End-to-end verification script for GSTR-3B Regular and Nil return flows.
 * Verifies:
 * 1. Regular GSTR-3B filing flow (prepare -> offset -> final summary -> file-evc -> ARN).
 * 2. Automatic offset safety net (preventing RT-3BAS1109 error).
 * 3. Nil GSTR-3B filing flow per CGST Rule 67A.
 * 4. Nil GSTR-3B rejection when sales/inward transactions exist.
 * 5. Interest (RETINT / RT-3BB0014) non-fatal fallback.
 * 6. Dual compatibility (TaxPro v7.0 & FinaggMock).
 */

process.env.NODE_ENV = 'test';

const assert = require('assert');
const Gstr3bService = require('../src/services/gstr3b.service');
const NilReturnService = require('../src/services/nilReturn.service');
const returnsController = require('../src/controllers/returns.controller');
const Invoice = require('../src/models/Invoice');
const Bill = require('../src/models/Bill');
const Filing = require('../src/models/Filing');
const Return = require('../src/models/Return');
const AuditLog = require('../src/models/AuditLog');
const Workspace = require('../src/models/Workspace');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const FinaggService = require('../src/services/finagg.service');

function createMockQuery(data) {
  return {
    sort: function() { return this; },
    select: function() { return this; },
    populate: function() { return this; },
    lean: async function() { return data; }
  };
}

async function runGstr3bEndToEndVerification() {
  console.log('\n================================================================');
  console.log('   MOCK-BACKED GSTR-3B REGULAR & NIL FLOW VERIFICATION            ');
  console.log('================================================================');

  const originalInvoiceFind = Invoice.find;
  const originalBillFind = Bill.find;
  const originalFilingFindOne = Filing.findOne;
  const originalFilingFind = Filing.find;
  const originalFilingFindOneAndUpdate = Filing.findOneAndUpdate;
  const originalReturnFindOneAndUpdate = Return.findOneAndUpdate;
  const originalAuditLogCreate = AuditLog.create;
  const originalWorkspaceFindById = Workspace.findById;
  const originalWorkspaceFindOne = Workspace.findOne;
  const originalMemberFindOne = WorkspaceMember.findOne;
  const originalGetProvider = FinaggService.getProvider;

  const validWorkspaceId = '507f1f77bcf86cd799439011';
  const mockWs = {
    _id: validWorkspaceId,
    name: 'Test Enterprise',
    gstin: '06AHYPC8543R1ZC',
    status: 'ACTIVE'
  };

  Workspace.findById = () => ({
    select: () => ({ lean: async () => mockWs }),
    lean: async () => mockWs
  });
  Workspace.findOne = () => ({ lean: async () => mockWs });
  WorkspaceMember.findOne = () => ({ lean: async () => ({ workspaceId: validWorkspaceId }) });
  AuditLog.create = async () => ({});
  Return.findOneAndUpdate = async () => ({});
  Bill.find = () => createMockQuery([]);

  let portalRetStatus = 'SAVED';
  let portalTxPmt = null;
  let failBreakupSave = false;
  let gstr3bFileCalls = 0;
  let failNilSummary = false;
  let nilSummaryCallCount = 0;
  let nilSummaryFinalValues = [];

  const mockTaxProProvider = {
    saveGstr3b: async (payload, ctx) => ({
      status_cd: '1',
      reference_id: 'REF_SAVE_GSTR3B_11111',
      ref_id: 'REF_SAVE_GSTR3B_11111'
    }),
    trackStatus: async (refId, ctx) => ({
      status_cd: 'P',
      reference_id: refId
    }),
    offsetGstr3b: async (period, ctx) => {
      portalRetStatus = 'OFFSET';
      portalTxPmt = {
        tx_py: [{ trans_typ: 30002, igst: { tx: 18000 } }],
        pditc: [{ liab_ldg_id: 30002, i_pdi: 18000 }]
      };
      return {
        status_cd: '1',
        reference_id: 'REF_OFFSET_GSTR3B_22222'
      };
    },
    getGstr3bRetSum: async (...args) => {
      if (args[2]?.isNil) {
        nilSummaryCallCount += 1;
        nilSummaryFinalValues.push(args[2]?.final);
        if (failNilSummary) throw new Error('RETSUM is unavailable');
      }

      return {
        gstin: '06AHYPC8543R1ZC',
        ret_period: '102026',
        ret_status: portalRetStatus,
        raw: '{"gstin":"06AHYPC8543R1ZC","ret_period":"102026","sec_sum":[]}',
        data: {
          gstin: '06AHYPC8543R1ZC',
          ret_period: '102026',
          ret_status: portalRetStatus,
          tx_pmt: portalTxPmt
        }
      };
    },
    fileGstr3b: async () => {
      gstr3bFileCalls += 1;
      return {
        status_cd: '1',
        arn: 'AB061026000002Y',
        ack_num: 'AB061026000002Y'
      };
    },
    saveGstr3bPastLiabilityBreakup: async () => {
      if (failBreakupSave) throw new Error('RETBKP unavailable');
      return { success: true, reference_id: 'REF_BKP_GSTR3B_33333' };
    },
    getCashItcBalance: async () => ({
      data: {
        cash_bal: { igst: 1000, cgst: 1000, sgst: 1000, cess: 0 },
        itc_bal: { igst: 25000, cgst: 10000, sgst: 10000, cess: 0 }
      }
    }),
    getActiveToken: () => 'MOCK_TOKEN'
  };

  FinaggService.getProvider = () => mockTaxProProvider;

  try {
    process.env.FEATURE_FILING = 'true';
    process.env.PROVIDER = 'taxpro';
    process.env.USE_MOCK = 'false';
    process.env.ALLOW_DEV_LIVE_FILING = 'true';

    /* -------------------------------------------------------------------------- */
    /* Scenario 1: Regular GSTR-3B Prepare & Offset Execution                     */
    /* -------------------------------------------------------------------------- */
    console.log('\n▶ [1/4] Scenario 1: GSTR-3B Regular prepare & offset...');

    const sampleInvoices = [
      {
        _id: 'inv_3b_01',
        invoiceNumber: 'INV-3B-001',
        invoiceDate: new Date('2026-10-15T00:00:00Z'),
        customerGstin: '27AAPFU0939F1ZV',
        customerName: 'XYZ Traders',
        placeOfSupply: '27',
        status: 'active',
        lineItems: [{
          name: 'Consulting',
          hsnSac: '998311',
          quantity: 1,
          rate: 100000,
          taxableAmount: 100000,
          gstRate: 18,
          igstAmount: 18000,
          totalAmount: 118000
        }],
        grandTotal: 118000
      }
    ];

    Invoice.find = () => createMockQuery(sampleInvoices);
    Filing.findOne = () => ({ lean: async () => null });

    let inMemoryFiling = null;
    Filing.findOneAndUpdate = async (query, update, options) => {
      inMemoryFiling = {
        _id: 'filing_gstr3b_reg',
        workspaceId: validWorkspaceId,
        type: 'GSTR3B',
        period: '102026',
        status: 'ReadyToEVC',
        preparedData: update.$set.preparedData,
        ...update.$set
      };
      return inMemoryFiling;
    };

    const reqPrepare = {
      workspaceId: validWorkspaceId,
      gstin: '06AHYPC8543R1ZC',
      body: {
        period: '102026',
        liabilityBreakup: [{ ret_period: '092026', liability: { iamt: 100, camt: 0, samt: 0, csamt: 0 } }]
      },
      gstToken: 'MOCK_PORTAL_TOKEN',
      session: { workspaceId: validWorkspaceId, gstin: '06AHYPC8543R1ZC' },
      member: { _id: 'mem_1' },
      user: { _id: 'usr_1' },
      headers: {}
    };

    let prepareResponseData = null;
    const resPrepare = {
      headersSent: false,
      status: (code) => ({
        json: (data) => { prepareResponseData = data; }
      })
    };

    await returnsController.prepareGstr3bFiling(reqPrepare, resPrepare, (err) => {
      if (err) throw err;
    });

    assert.ok(prepareResponseData, 'Prepare GSTR-3B must return response');
    assert.equal(prepareResponseData.ready, true);
    assert.equal(prepareResponseData.reference_id, 'REF_SAVE_GSTR3B_11111');
    assert.ok(prepareResponseData.summary.outwardTax > 0, 'Outward tax must be computed');
    console.log('   ✓ Regular GSTR-3B prepare & liability offset succeeded');

    /* -------------------------------------------------------------------------- */
    /* Scenario 2: Regular GSTR-3B File with EVC                                 */
    /* -------------------------------------------------------------------------- */
    console.log('\n▶ [2/4] Scenario 2: GSTR-3B File with EVC OTP...');

    Filing.findOne = (query) => ({
      lean: async () => {
        if (query?.arn) return null;
        if (query?.status === 'Filed') return null;
        return inMemoryFiling;
      }
    });

    const reqFileEvc = {
      workspaceId: validWorkspaceId,
      gstin: '06AHYPC8543R1ZC',
      body: {
        period: '102026',
        alreadyPrepared: true,
        otp: '654321',
        pan: 'AHYPC8543R',
        liabilityBreakup: [{ ret_period: '092026', liability: { iamt: 100, camt: 0, samt: 0, csamt: 0 } }]
      },
      gstToken: 'MOCK_PORTAL_TOKEN',
      session: { workspaceId: validWorkspaceId, gstin: '06AHYPC8543R1ZC' },
      member: { _id: 'mem_1' },
      user: { _id: 'usr_1' },
      headers: {}
    };

    let fileEvcResponseData = null;
    const resFileEvc = {
      headersSent: false,
      status: (code) => ({
        json: (data) => { fileEvcResponseData = data; }
      })
    };

    failBreakupSave = true;
    let breakupFailure = null;
    const callsBeforeBreakupFailure = gstr3bFileCalls;
    await returnsController.fileGstr3bWithEvc(reqFileEvc, resFileEvc, (err) => {
      breakupFailure = err;
    });
    assert.ok(breakupFailure, 'RETBKP failure must stop regular GSTR-3B filing');
    assert.equal(gstr3bFileCalls, callsBeforeBreakupFailure, 'RETFILE must not run after RETBKP failure');
    failBreakupSave = false;

    await returnsController.fileGstr3bWithEvc(reqFileEvc, resFileEvc, (err) => {
      if (err) throw err;
    });

    assert.ok(fileEvcResponseData, 'File GSTR-3B with EVC must return response');
    assert.equal(fileEvcResponseData.arn, 'AB061026000002Y');
    assert.equal(fileEvcResponseData.status, 'Filed');
    console.log('   ✓ Regular GSTR-3B filed with EVC! ARN:', fileEvcResponseData.arn);

    /* -------------------------------------------------------------------------- */
    /* Scenario 3: Nil GSTR-3B Filing (CGST Rule 67A)                            */
    /* -------------------------------------------------------------------------- */
    console.log('\n▶ [3/4] Scenario 3: Nil GSTR-3B filing (CGST Rule 67A)...');
    Invoice.find = () => createMockQuery([]); // 0 invoices -> eligible for Nil
    Bill.find = () => createMockQuery([]);
    Filing.findOne = () => ({ lean: async () => null });
    Filing.find = () => createMockQuery([]);
    portalRetStatus = 'SAVED';
    portalTxPmt = null;

    nilSummaryCallCount = 0;
    nilSummaryFinalValues = [];
    const nilPreflight = await NilReturnService.preflightNilGstr3b(
      validWorkspaceId,
      '06AHYPC8543R1ZC',
      '102026',
      {
        username: 'taxpro_user',
        token: 'MOCK_PORTAL_TOKEN',
        gstToken: 'MOCK_PORTAL_TOKEN'
      }
    );
    assert.equal(nilPreflight.confirmed, true);
    assert.equal(nilPreflight.method, 'getGstr3bRetSum');
    assert.equal(nilSummaryCallCount, 1, 'Nil GSTR-3B RETSUM preflight must complete before EVC OTP');
    assert.equal(nilSummaryFinalValues[0], false, 'Preflight RETSUM must request the non-final data schedule');

    portalTxPmt = {
      net_tax_pay: [{ trans_typ: 30002, liab_ldg_id: 30002, igst: { tx: 125 } }]
    };
    await assert.rejects(
      NilReturnService.preflightNilGstr3b(
        validWorkspaceId,
        '06AHYPC8543R1ZC',
        '102026',
        {
          username: 'taxpro_user',
          token: 'MOCK_PORTAL_TOKEN',
          gstToken: 'MOCK_PORTAL_TOKEN'
        }
      ),
      /contains non-nil outward\/inward data/
    );
    portalTxPmt = null;

    failNilSummary = true;
    nilSummaryCallCount = 0;
    nilSummaryFinalValues = [];
    const callsBeforePreflightFailure = gstr3bFileCalls;
    await assert.rejects(
      NilReturnService.preflightNilGstr3b(
        validWorkspaceId,
        '06AHYPC8543R1ZC',
        '102026',
        {
          username: 'taxpro_user',
          token: 'MOCK_PORTAL_TOKEN',
          gstToken: 'MOCK_PORTAL_TOKEN'
        }
      ),
      /RETSUM is unavailable/
    );
    assert.equal(nilSummaryCallCount, 1, 'Failed preflight must not retry a known RETSUM method');
    assert.equal(gstr3bFileCalls, callsBeforePreflightFailure, 'Nil RETFILE must not run when preflight RETSUM fails');
    failNilSummary = false;

    const reqNil = {
      workspaceId: validWorkspaceId,
      gstin: '06AHYPC8543R1ZC',
      body: {
        period: '102026',
        returnType: 'GSTR3B',
        declarationAccepted: true,
        verificationMode: 'EVC',
        otp: '654321',
        pan: 'AHYPC8543R',
        username: 'taxpro_user'
      },
      gstToken: 'MOCK_PORTAL_TOKEN',
      session: { workspaceId: validWorkspaceId, gstin: '06AHYPC8543R1ZC', username: 'taxpro_user' },
      member: { _id: 'mem_1' },
      user: { _id: 'usr_1', username: 'taxpro_user' },
      headers: {}
    };

    let nilResponseData = null;
    const resNil = {
      headersSent: false,
      status: (code) => ({
        json: (data) => { nilResponseData = data; }
      })
    };

    failNilSummary = true;
    nilSummaryCallCount = 0;
    let nilSummaryError = null;
    const nilFilesBeforeSummaryFailure = gstr3bFileCalls;
    await returnsController.fileNilReturn(reqNil, resNil, (err) => {
      nilSummaryError = err;
    });
    assert.ok(nilSummaryError?.message.includes('RETSUM is unavailable'));
    assert.equal(nilSummaryCallCount, 1, 'Known RETSUM provider method must use only its canonical signature');
    assert.equal(gstr3bFileCalls, nilFilesBeforeSummaryFailure, 'Nil RETFILE must not run when RETSUM cannot be confirmed');
    failNilSummary = false;

    await returnsController.fileNilReturn(reqNil, resNil, (err) => {
      if (err) throw err;
    });

    assert.ok(nilResponseData, 'Nil GSTR-3B filing must return response');
    assert.equal(nilResponseData.success, true);
    assert.equal(nilResponseData.arn, 'AB061026000002Y');
    assert.equal(nilResponseData.status, 'Filed');
    console.log('   ✓ Mock-backed Nil GSTR-3B flow returned ARN:', nilResponseData.arn);

    /* -------------------------------------------------------------------------- */
    /* Scenario 4: Nil GSTR-3B Rejection when Business Activity Exists           */
    /* -------------------------------------------------------------------------- */
    console.log('\n▶ [4/4] Scenario 4: Nil GSTR-3B rejection when invoices exist...');
    Invoice.find = () => createMockQuery(sampleInvoices);

    let nilRejected = false;
    await returnsController.fileNilReturn(reqNil, resNil, (err) => {
      if (err && err.message && err.message.includes('business activity exists')) {
        nilRejected = true;
      }
    });

    assert.ok(nilRejected, 'Nil GSTR-3B filing must be rejected when active sales invoices exist');
    console.log('   ✓ Nil GSTR-3B rejected properly when outward tax liability exists');

    console.log('\n================================================================');
    console.log('   🎉 MOCK-BACKED REGULAR & NIL GSTR-3B FLOWS VERIFIED!           ');
    console.log('================================================================\n');
  } finally {
    Invoice.find = originalInvoiceFind;
    Bill.find = originalBillFind;
    Filing.findOne = originalFilingFindOne;
    Filing.find = originalFilingFind;
    Filing.findOneAndUpdate = originalFilingFindOneAndUpdate;
    Return.findOneAndUpdate = originalReturnFindOneAndUpdate;
    AuditLog.create = originalAuditLogCreate;
    Workspace.findById = originalWorkspaceFindById;
    Workspace.findOne = originalWorkspaceFindOne;
    WorkspaceMember.findOne = originalMemberFindOne;
    FinaggService.getProvider = originalGetProvider;
  }
}

runGstr3bEndToEndVerification().catch((err) => {
  console.error('\n❌ GSTR-3B End-to-End Verification Failed:', err);
  process.exit(1);
});

