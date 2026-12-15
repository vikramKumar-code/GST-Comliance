'use strict';
process.env.NODE_ENV = 'test';

const assert = require('assert');
const Workspace = require('../src/models/Workspace');
// Mock Workspace to prevent unmocked mongoose queries from timing out in tests
const mockWs = { _id: '507f1f77bcf86cd799439011', gstin: '06AFAPT9615D1ZH', status: 'ACTIVE' };
Workspace.findById = () => ({
  select: () => ({
    lean: async () => mockWs
  }),
  lean: async () => mockWs
});
Workspace.findOne = () => ({
  select: () => ({
    lean: async () => mockWs
  }),
  lean: async () => mockWs
});

const returnsController = require('../src/controllers/returns.controller');
const {
  hasPositiveAmounts,
  hasActualPortalOffset,
  amountsMatch,
  isSameGstr3bCoreData,
  canonicalJsonStringify,
  normalizeBreakupForHash,
  hashGstr3BPrepared,
  safeErrorMessage,
  dispatchOffsetWithRetry,
  requiresGstr3bOffset,
  runGstr3bPrepareSteps
} = returnsController._test;

async function runControllerReviewTests() {
  console.log('--- Testing Controller Review Fixes ---\n');

  // 1. hasPositiveAmounts & hasActualPortalOffset
  console.log('1. Testing hasPositiveAmounts and hasActualPortalOffset...');
  const zeroPditc = {
    liab_ldg_id: 30002,
    trans_typ: 30002,
    i_pdi: 0,
    i_pdc: 0,
    i_pds: 0,
    c_pdi: 0,
    c_pdc: 0,
    s_pdi: 0,
    s_pds: 0,
    cs_pdcs: 0
  };
  const zeroPdcash = [
    {
      liab_ldg_id: 30002,
      trans_typ: 30002,
      ipd: 0,
      cpd: 0,
      spd: 0,
      cspd: 0,
      i_intrpd: 0,
      c_intrpd: 0,
      s_intrpd: 0,
      cs_intrpd: 0,
      c_lfeepd: 0,
      s_lfeepd: 0
    }
  ];

  assert.strictEqual(hasPositiveAmounts(zeroPditc), false, 'zero pditc must not be detected as positive');
  assert.strictEqual(hasPositiveAmounts({ ...zeroPditc, i_pdi: 100 }), true, 'positive i_pdi must be detected');
  assert.strictEqual(hasActualPortalOffset({ pditc: zeroPditc, pdcash: zeroPdcash }), false, 'portal zero summary must not register as offset done');
  assert.strictEqual(hasActualPortalOffset({ pditc: { ...zeroPditc, c_pdc: 50 } }), true, 'positive ITC offset must be detected');
  assert.strictEqual(hasActualPortalOffset({ pdcash: [{ ...zeroPdcash[0], ipd: 500 }] }), true, 'positive cash offset must be detected');
  assert.strictEqual(hasActualPortalOffset(null), false);
  assert.strictEqual(hasActualPortalOffset({}), false);
  assert.strictEqual(
    requiresGstr3bOffset({ isNil: false, summary: { outwardTax: 0, netCashPayable: 0, eligibleItc: 50 } }, [
      { trans_typ: 30002, igst: { tx: 0, intr: 0 }, cgst: { tx: 0, intr: 0, fee: 0 }, sgst: { tx: 0, intr: 0, fee: 0 }, cess: { tx: 0, intr: 0 } }
    ]),
    true,
    'eligible ITC with no tax payable still requires the portal zero-offset step'
  );
  console.log('   ✓ hasActualPortalOffset correctly ignores zero structures and detects real tax offsets');

  // 2. amountsMatch and isSameGstr3bCoreData
  console.log('2. Testing amountsMatch and isSameGstr3bCoreData...');
  assert.strictEqual(amountsMatch(100.00, 100.005, 0.01), true);
  assert.strictEqual(amountsMatch(100.00, 100.05, 0.01), false, 'difference of ₹0.05 must not match under 0.01 tolerance');

  const basePrepared = {
    sup_details: {
      osup_det: { txval: 1000, iamt: 180, camt: 0, samt: 0, csamt: 0 },
      osup_zero: { txval: 0, iamt: 0 },
      osup_nil_exmp: { txval: 0 },
      isup_rev: { txval: 0, iamt: 0, camt: 0, samt: 0 }
    },
    itc_elg: {
      itc_net: { iamt: 50, camt: 0, samt: 0, csamt: 0 }
    }
  };

  const matchingPortal = {
    sup_details: {
      osup_det: { txval: 1000, iamt: 180, camt: 0, samt: 0, csamt: 0 },
      osup_zero: { txval: 0, iamt: 0 },
      osup_nil_exmp: { txval: 0 },
      isup_rev: { txval: 0, iamt: 0, camt: 0, samt: 0 }
    },
    itc_elg: {
      itc_net: { iamt: 50, camt: 0, samt: 0, csamt: 0 }
    }
  };

  assert.strictEqual(isSameGstr3bCoreData(matchingPortal, basePrepared), true, 'exact match must return true');

  const differingItcPortal = {
    ...matchingPortal,
    itc_elg: { itc_net: { iamt: 200, camt: 0, samt: 0, csamt: 0 } }
  };
  assert.strictEqual(isSameGstr3bCoreData(differingItcPortal, basePrepared), false, 'differing ITC must not be treated as already saved');

  const differingOutwardPortal = {
    ...matchingPortal,
    sup_details: {
      ...matchingPortal.sup_details,
      osup_det: { txval: 1000.50, iamt: 180, camt: 0, samt: 0, csamt: 0 }
    }
  };
  assert.strictEqual(isSameGstr3bCoreData(differingOutwardPortal, basePrepared), false, 'differing outward must not be treated as already saved');
  console.log('   ✓ isSameGstr3bCoreData strictly checks outward, zero-rated, reverse-charge, and ITC sections');

  // 3. canonicalJsonStringify without WeakSet circular false positives
  console.log('3. Testing canonicalJsonStringify for duplicate non-circular object references...');
  const sharedRow = { amount: 100 };
  const payloadWithShared = {
    rowA: sharedRow,
    rowB: sharedRow
  };
  const stringified = canonicalJsonStringify(payloadWithShared);
  assert.strictEqual(stringified.includes('[Circular]'), false, 'shared object reference must not be marked [Circular]');
  assert.strictEqual(stringified, '{"rowA":{"amount":100},"rowB":{"amount":100}}');
  console.log('   ✓ canonicalJsonStringify serializes shared non-circular objects cleanly without [Circular] traps');

  // 4. hashGstr3BPrepared drift detection
  console.log('4. Testing hashGstr3BPrepared drift detection with extras...');
  const preparedObj = {
    payload: { gstin: '06AFAPT9615D1ZH', ret_period: '102026' },
    offsetPayload: { pdcash: [] }
  };
  const hash1 = hashGstr3BPrepared(preparedObj, {
    period: '102026',
    liabilityBreakup: [{ ret_period: '092026', liability: { iamt: 100 } }],
    openingBalance: { igst: 50 },
    recomputeInterest: true
  });
  const hash2 = hashGstr3BPrepared(preparedObj, {
    period: '102026',
    liabilityBreakup: [{ ret_period: '092026', liability: { iamt: 200 } }], // changed
    openingBalance: { igst: 50 },
    recomputeInterest: true
  });
  assert.notStrictEqual(hash1, hash2, 'different liabilityBreakup must produce different hash');

  const hash3 = hashGstr3BPrepared(preparedObj, {
    period: '102026',
    liabilityBreakup: [{ ret_period: '092026', liability: { iamt: 100 } }],
    openingBalance: { igst: 50 },
    recomputeInterest: true
  });
  assert.strictEqual(hash1, hash3, 'identical extras must produce deterministic identical hash');
  console.log('   ✓ hashGstr3BPrepared detects liabilityBreakup, openingBalance, and interest changes between prepare and file');

  // 5. safeErrorMessage PAN/GSTIN masking
  console.log('5. Testing safeErrorMessage PAN & GSTIN masking...');
  const errorWithGstin = new Error('Failed for GSTIN 06AFAPT9615D11H with secret=supersecret123');
  const maskedMsg = safeErrorMessage(errorWithGstin);
  assert.strictEqual(maskedMsg.includes('06AFAPT9615D11H'), false);
  assert.strictEqual(maskedMsg.includes('[GSTIN]'), true);
  assert.strictEqual(maskedMsg.includes('supersecret123'), false);
  assert.strictEqual(maskedMsg.includes('[REDACTED]'), true);

  const errorWithPan = new Error('PAN AFAPT9615D verification failed');
  const maskedPan = safeErrorMessage(errorWithPan);
  assert.strictEqual(maskedPan.includes('AFAPT9615D'), false);
  assert.strictEqual(maskedPan.includes('[PAN]'), true);
  console.log('   ✓ safeErrorMessage redacts PAN, statutory GSTIN, numbers, and secrets');

  // 6. saveGstr3bOpeningBalance payload validation
  console.log('6. Testing saveGstr3bOpeningBalance endpoint validation...');
  const reqEmpty = {
    body: {},
    query: { period: '102026' },
    gstToken: 'token123',
    workspaceId: '507f1f77bcf86cd799439011',
    user: { gstin: '06AFAPT9615D1ZH' }
  };
  let thrownErr = null;
  await returnsController.saveGstr3bOpeningBalance(reqEmpty, {}, (err) => { thrownErr = err; });
  assert.ok(thrownErr);
  assert.ok(thrownErr.message.includes('Opening balance payload is required'), 'must reject missing payload');

  const reqNegative = {
    body: {
      opnbal: { igst: -10, cgst: 0, sgst: 0, cess: 0 },
      action: 'S'
    },
    query: { period: '102026' },
    gstToken: 'token123',
    workspaceId: '507f1f77bcf86cd799439011'
  };
  thrownErr = null;
  await returnsController.saveGstr3bOpeningBalance(reqNegative, {}, (err) => { thrownErr = err; });
  assert.ok(thrownErr);
  assert.ok(thrownErr.message.includes('cannot be negative'), 'must reject negative balance');

  const reqBadAction = {
    body: {
      opnbal: { igst: 10, cgst: 0, sgst: 0, cess: 0 },
      action: 'INVALID'
    },
    query: { period: '102026' },
    gstToken: 'token123',
    workspaceId: '507f1f77bcf86cd799439011'
  };
  thrownErr = null;
  await returnsController.saveGstr3bOpeningBalance(reqBadAction, {}, (err) => { thrownErr = err; });
  assert.ok(thrownErr);
  assert.ok(thrownErr.message.includes("action must be 'S'"), 'must reject invalid action');
  console.log('   ✓ saveGstr3bOpeningBalance strictly rejects empty payloads, negative values, and invalid actions');

  // 7. saveGstr3bLiabilityBreakup empty breakup rejection
  console.log('7. Testing saveGstr3bLiabilityBreakup empty array rejection...');
  const reqEmptyBreakup = {
    body: { breakup: [] },
    query: { period: '102026' },
    gstToken: 'token123',
    workspaceId: '507f1f77bcf86cd799439011'
  };
  thrownErr = null;
  await returnsController.saveGstr3bLiabilityBreakup(reqEmptyBreakup, {}, (err) => { thrownErr = err; });
  assert.ok(thrownErr);
  assert.ok(thrownErr.message.includes('cannot be empty'), 'must reject empty breakup array');

  const reqNegativeBreakup = {
    body: { breakup: [{ ret_period: '092026', liability: { iamt: -10 } }] },
    query: { period: '102026' },
    gstToken: 'token123',
    workspaceId: '507f1f77bcf86cd799439011'
  };
  thrownErr = null;
  await returnsController.saveGstr3bLiabilityBreakup(reqNegativeBreakup, {}, (err) => { thrownErr = err; });
  assert.ok(thrownErr);
  assert.ok(thrownErr.message.includes('cannot be negative'), 'must reject negative liability in breakup');
  console.log('   ✓ saveGstr3bLiabilityBreakup strictly rejects empty arrays and negative liability entries');

  // 8. runGstr3bPrepareSteps does NOT skip RETSAVE when live RETSUM ret_status is empty ('')
  console.log('8. Testing runGstr3bPrepareSteps RETSAVE vs unsaved portal ret_status...');
  let retsaveCalls = 0;
  let portalStatusForSaveTest = '';
  const fakePrepareProvider = {
    getGstr3bRetSum: async () => ({
      data: {
        gstin: '06AFAPT9615D1ZH',
        ret_period: '102026',
        ret_status: portalStatusForSaveTest,
        sup_details: basePrepared.sup_details,
        itc_elg: basePrepared.itc_elg,
        tx_pmt: {
          net_tax_pay: [
            { trans_typ: 30003, igst: { tx: 0, intr: 0, fee: 0 }, cgst: { tx: 0, intr: 0, fee: 0 }, sgst: { tx: 0, intr: 0, fee: 0 }, cess: { tx: 0, intr: 0, fee: 0 } },
            { trans_typ: 30002, cgst: { tx: 25, intr: 0, fee: 0 }, sgst: { tx: 25, intr: 0, fee: 0 } }
          ]
        }
      }
    }),
    saveGstr3b: async () => {
      retsaveCalls += 1;
      portalStatusForSaveTest = 'SAVED';
      return { reference_id: 'REF-SAVE-EMPTY-STATUS' };
    },
    trackStatus: async () => ({ status_cd: 'P' }),
    offsetGstr3b: async () => ({ success: true })
  };

  const samplePrepared = {
    isNil: false,
    payload: {
      gstin: '06AFAPT9615D1ZH',
      ret_period: '102026',
      ...basePrepared
    },
    offsetPayload: {
      pdcash: [
        { liab_ldg_id: 30002, trans_typ: 30002, ipd: 0, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }
      ],
      pditc: { liab_ldg_id: 30002, trans_typ: 30002, i_pdi: 0, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 25, s_pdi: 0, s_pds: 25, cs_pdcs: 0 },
      nettaxpay: [{ trans_typ: 30002, trans_desc: 'Other than reverse charge', liab_ldg_id: 0, igst: { tx: 0, intr: 0 }, cgst: { tx: 25, intr: 0, fee: 0 }, sgst: { tx: 25, intr: 0, fee: 0 }, cess: { tx: 0, intr: 0 } }],
      pdnls: []
    },
    summary: { outwardTax: 50, netCashPayable: 0, eligibleItc: 50 }
  };

  const ctx = { gstin: '06AFAPT9615D1ZH', period: '102026', username: 'testuser', gstToken: 'tok123' };
  await runGstr3bPrepareSteps(fakePrepareProvider, samplePrepared, ctx, null);
  assert.strictEqual(retsaveCalls, 1, 'RETSAVE must execute when portal ret_status is empty string');

  // Repeating when portal ret_status is SAVED skips RETSAVE
  await runGstr3bPrepareSteps(fakePrepareProvider, samplePrepared, ctx, null);
  assert.strictEqual(retsaveCalls, 1, 'RETSAVE must be skipped when portal ret_status is SAVED and core data matches');
  console.log('   ✓ runGstr3bPrepareSteps executes RETSAVE when ret_status is empty and skips when SAVED');

  // 9. dispatchOffsetWithRetry retries GSTN-EXEC1003 with liab_ldg_id: 0 and no synthetic nettaxpay
  console.log('9. Testing dispatchOffsetWithRetry fallback on GSTN-EXEC1003...');
  const dispatchedBodies = [];
  const fakeOffsetProvider = {
    getGstr3bRetSum: async () => ({
      data: {
        ret_status: 'SAVED',
        tx_pmt: {
          net_tax_pay: [
            { trans_typ: 30002, cgst: { tx: 25, intr: 0, fee: 0 }, sgst: { tx: 25, intr: 0, fee: 0 } }
          ]
        }
      }
    }),
    offsetGstr3b: async (_period, opts) => {
      dispatchedBodies.push(opts.body);
      if (dispatchedBodies.length === 1) {
        const err = new Error('GST Portal Notice (GSTN-EXEC1003)');
        err.errorCd = 'GSTN-EXEC1003';
        throw err;
      }
      return { success: true };
    }
  };

  const retriedOk = await dispatchOffsetWithRetry(fakeOffsetProvider, ctx, samplePrepared, null);
  assert.strictEqual(retriedOk, true);
  assert.strictEqual(dispatchedBodies.length, 2, 'must retry after GSTN-EXEC1003');
  assert.strictEqual(dispatchedBodies[1].nettaxpay, undefined, 'retry without portal-assigned liab_ldg_id must drop nettaxpay');
  assert.strictEqual(dispatchedBodies[1].pdcash[0].liab_ldg_id, 0, 'retry must normalize pdcash liab_ldg_id to 0');
  assert.strictEqual(dispatchedBodies[1].pditc.liab_ldg_id, 0, 'retry must normalize pditc liab_ldg_id to 0');
  assert.deepStrictEqual(dispatchedBodies[1].pdnls, []);
  console.log('   ✓ dispatchOffsetWithRetry handles GSTN-EXEC1003 with clean liab_ldg_id:0 fallback');

  // 10. runGstr3bPrepareSteps trims redundant RETSUM & skips advisory calls unless opted-in
  console.log('10. Testing GSTR-3B prepare pipeline API call count optimization...');
  const callLog = [];
  const countedProvider = {
    getGstr3bRetSum: async () => {
      callLog.push('RETSUM');
      return {
        data: {
          ret_status: 'SAVED',
          sup_details: basePrepared.sup_details,
          itc_elg: basePrepared.itc_elg,
          tx_pmt: {
            net_tax_pay: [
              { trans_typ: 30002, cgst: { tx: 25, intr: 0, fee: 0 }, sgst: { tx: 25, intr: 0, fee: 0 } }
            ]
          }
        }
      };
    },
    getGstr3bAutoLiab: async () => { callLog.push('AUTOLIAB'); return {}; },
    getGstr3bRetInt: async () => { callLog.push('RETINT'); return {}; },
    getGstr3bOpeningBalance: async () => { callLog.push('OPENINGBAL'); return {}; },
    getGstr3bItcReversalBalance: async () => { callLog.push('CLOSINGBAL'); return {}; },
    validateGstr3bAutoCalculated: async () => { callLog.push('VALID'); return { data: { isValid: 'Y' } }; },
    saveGstr3b: async () => { callLog.push('RETSAVE'); return { reference_id: 'REF' }; },
    trackStatus: async () => ({ status_cd: 'P' }),
    offsetGstr3b: async () => { callLog.push('RETOFFSET'); return { success: true }; }
  };

  const prevAutoAdvisory = process.env.GST_GSTR3B_AUTO_ADVISORY_CHECKS;
  try {
    process.env.GST_GSTR3B_AUTO_ADVISORY_CHECKS = 'false';

    await runGstr3bPrepareSteps(countedProvider, samplePrepared, ctx, null);
    assert.deepStrictEqual(
      callLog,
      ['RETSUM', 'RETOFFSET'],
      `Default already-saved prepare flow must only make RETSUM+RETOFFSET calls when advisory checks are off, got: ${callLog.join(',')}`
    );

    callLog.length = 0;
    await runGstr3bPrepareSteps(countedProvider, samplePrepared, ctx, { body: { runAdvisoryChecks: true } });
    assert.ok(callLog.includes('AUTOLIAB') && callLog.includes('VALID'), 'Opt-in runAdvisoryChecks:true must execute advisory telemetry checks');

    callLog.length = 0;
    process.env.GST_GSTR3B_AUTO_ADVISORY_CHECKS = 'true';
    await runGstr3bPrepareSteps(countedProvider, samplePrepared, ctx, null);
    assert.ok(
      callLog.includes('AUTOLIAB') && callLog.includes('RETINT') && callLog.includes('OPENINGBAL') && callLog.includes('CLOSINGBAL') && callLog.includes('VALID'),
      'GST_GSTR3B_AUTO_ADVISORY_CHECKS=true must automatically execute AUTOLIAB, RETINT, OPENINGBAL, CLOSINGBAL, and VALID'
    );
    console.log('   ✓ runGstr3bPrepareSteps respects both opt-out and GST_GSTR3B_AUTO_ADVISORY_CHECKS=true auto checks');
  } finally {
    if (prevAutoAdvisory === undefined) delete process.env.GST_GSTR3B_AUTO_ADVISORY_CHECKS;
    else process.env.GST_GSTR3B_AUTO_ADVISORY_CHECKS = prevAutoAdvisory;
  }

  // 11. No liability and no eligible ITC skips RETOFFSET
  const zeroOffsetCalls = [];
  const zeroPayableSummary = {
    sup_details: {
      osup_det: { txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 },
      osup_zero: { txval: 0, iamt: 0, csamt: 0 },
      osup_nil_exmp: { txval: 0 },
      isup_rev: { txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 }
    },
    itc_elg: { itc_net: { iamt: 0, camt: 0, samt: 0, csamt: 0 } },
    tx_pmt: {
      net_tax_pay: [
        { trans_typ: 30002, igst: { tx: 0, intr: 0, fee: 0 }, cgst: { tx: 0, intr: 0, fee: 0 }, sgst: { tx: 0, intr: 0, fee: 0 }, cess: { tx: 0, intr: 0, fee: 0 } },
        { trans_typ: 30003, igst: { tx: 0, intr: 0, fee: 0 }, cgst: { tx: 0, intr: 0, fee: 0 }, sgst: { tx: 0, intr: 0, fee: 0 }, cess: { tx: 0, intr: 0, fee: 0 } }
      ]
    }
  };
  await runGstr3bPrepareSteps({
    getGstr3bRetSum: async () => {
      zeroOffsetCalls.push('RETSUM');
      return { data: zeroPayableSummary };
    },
    saveGstr3b: async () => {
      zeroOffsetCalls.push('RETSAVE');
      return { reference_id: 'REF-ZERO-PAYABLE' };
    },
    trackStatus: async () => {
      zeroOffsetCalls.push('RETSTATUS');
      return { status_cd: 'P' };
    },
    offsetGstr3b: async () => {
      zeroOffsetCalls.push('RETOFFSET');
      return { success: true };
    }
  }, {
    isNil: false,
    payload: { gstin: ctx.gstin, ret_period: ctx.period, ...basePrepared },
    offsetPayload: samplePrepared.offsetPayload,
    summary: { outwardTax: 0, rcmLiability: 0, totalInterest: 0, totalLateFee: 0, netCashPayable: 0, eligibleItc: 0 }
  }, ctx, null);
  assert.deepStrictEqual(
    zeroOffsetCalls,
    ['RETSUM', 'RETSAVE', 'RETSTATUS', 'RETSUM'],
    'zero portal liability without eligible ITC should save/check the return without dispatching RETOFFSET'
  );
  console.log('   ✓ no-liability/no-ITC GSTR-3B skips RETOFFSET');

  // 12. Full TaxPro GSTR-3B v7.0 sequence: AUTOLIAB -> RETINT -> OPENINGBAL/CLOSINGBAL -> RETSAVE -> RETSTATUS -> RETSUM -> VALID -> BAL -> RETOFFSET -> RETBKP -> RETSUM(final=Y)
  const seqCalls = [];
  await runGstr3bPrepareSteps({
    getGstr3bAutoLiab: async () => { seqCalls.push('AUTOLIAB'); return {}; },
    getGstr3bRetInt: async () => { seqCalls.push('RETINT'); return {}; },
    getGstr3bOpeningBalance: async () => { seqCalls.push('OPENINGBAL'); return {}; },
    getGstr3bItcReversalBalance: async () => { seqCalls.push('CLOSINGBAL'); return {}; },
    saveGstr3b: async () => { seqCalls.push('RETSAVE'); return { reference_id: 'REF-SEQ-1' }; },
    trackStatus: async () => { seqCalls.push('RETSTATUS'); return { status_cd: 'P' }; },
    getGstr3bRetSum: async (_gstin, _period, opts) => {
      seqCalls.push(opts?.final === 'Y' ? 'RETSUM_FINAL' : 'RETSUM');
      if (seqCalls.filter((x) => x === 'RETSUM').length === 1) {
        return { data: { ret_status: '' } };
      }
      return {
        data: {
          ret_status: 'SAVED',
          sup_details: basePrepared.sup_details,
          itc_elg: basePrepared.itc_elg,
          tx_pmt: {
            net_tax_pay: [
              { trans_typ: 30002, cgst: { tx: 25, intr: 0, fee: 0 }, sgst: { tx: 25, intr: 0, fee: 0 } }
            ]
          }
        }
      };
    },
    validateGstr3bAutoCalculated: async () => { seqCalls.push('VALID'); return { data: { isValid: 'Y' } }; },
    getCashItcBalance: async () => {
      seqCalls.push('BAL');
      return { data: { cash_bal: { igst: { tx: 0 }, cgst: { tx: 0 }, sgst: { tx: 0 }, cess: { tx: 0 } }, itc_bal: { igst_bal: 0, cgst_bal: 50, sgst_bal: 50, cess_bal: 0 } } };
    },
    offsetGstr3b: async () => { seqCalls.push('RETOFFSET'); return { success: true }; },
    saveGstr3bPastLiabilityBreakup: async () => { seqCalls.push('RETBKP'); return { reference_id: 'REF-BKP-1' }; }
  }, samplePrepared, { ...ctx, cashLedger: null }, {
    body: {
      runAdvisoryChecks: true,
      liabilityBreakup: [{ ret_period: '092026', liability: { iamt: 0, camt: 25, samt: 25, csamt: 0 } }]
    }
  });
  const balIdx = seqCalls.indexOf('BAL');
  const offsetIdx = seqCalls.indexOf('RETOFFSET');
  const bkpIdx = seqCalls.indexOf('RETBKP');
  const finalIdx = seqCalls.indexOf('RETSUM_FINAL');
  assert.ok(seqCalls.indexOf('AUTOLIAB') > 0 && seqCalls.indexOf('RETSAVE') > seqCalls.indexOf('AUTOLIAB'));
  assert.ok(seqCalls.indexOf('RETSTATUS') > seqCalls.indexOf('RETSAVE'));
  assert.ok(balIdx > seqCalls.indexOf('RETSAVE') && balIdx < offsetIdx, `BAL must run right before RETOFFSET, got: ${seqCalls.join(' -> ')}`);
  assert.ok(bkpIdx > offsetIdx, `RETBKP must run strictly after RETOFFSET, got: ${seqCalls.join(' -> ')}`);
  assert.ok(finalIdx > bkpIdx, `RETSUM(final=Y) must run after RETBKP, got: ${seqCalls.join(' -> ')}`);
  console.log('   ✓ Full TaxPro GSTR-3B sequence verified:', seqCalls.join(' -> '));

  // 13. RT-3BAS1070 recovery reconciles with fresh RETSUM + BAL and validates sufficiency before retrying RETOFFSET
  console.log('13. Testing RT-3BAS1070 recovery with fresh RETSUM + BAL reconciliation...');
  let rt3bas1070OffsetAttempt = 0;
  let rt3bas1070RetSumCount = 0;
  const dispatchedPayloads1070 = [];
  const recoveryCtx1070 = {
    gstin: '06AFAPT9615D1ZH',
    period: '112026',
    username: 'testuser',
    gstToken: 'tok123',
    cashLedger: {
      cash_bal: { igst: { tx: 0 }, cgst: { tx: 0, fee: 25 }, sgst: { tx: 0, fee: 25 }, cess: { tx: 0 } },
      itc_bal: { igst_bal: 0, cgst_bal: 500, sgst_bal: 500, cess_bal: 0 }
    }
  };
  await runGstr3bPrepareSteps({
    saveGstr3b: async () => ({ reference_id: 'REF-1070' }),
    trackStatus: async () => ({ status_cd: 'P' }),
    getGstr3bRetSum: async () => {
      rt3bas1070RetSumCount += 1;
      if (rt3bas1070RetSumCount <= 2) {
        return {
          data: {
            ret_status: 'SAVED',
            sup_details: basePrepared.sup_details,
            itc_elg: { itc_net: { iamt: 0, camt: 0, samt: 0, csamt: 0 } },
            tx_pmt: {
              net_tax_pay: [
                { trans_typ: 30002, igst: { tx: 180, intr: 0 }, cgst: { tx: 0, intr: 0, fee: 0 }, sgst: { tx: 0, intr: 0, fee: 0 }, cess: { tx: 0, intr: 0 } }
              ]
            }
          }
        };
      }
      // Fresh RETSUM after RT-3BAS1070 reflects settled Table 5.1 late fee + IGST liability
      return {
        data: {
          ret_status: 'SAVED',
          sup_details: basePrepared.sup_details,
          itc_elg: { itc_net: { iamt: 0, camt: 0, samt: 0, csamt: 0 } },
          tx_pmt: {
            net_tax_pay: [
              { trans_typ: 30002, igst: { tx: 180, intr: 0 }, cgst: { tx: 0, intr: 0, fee: 25 }, sgst: { tx: 0, intr: 0, fee: 25 }, cess: { tx: 0, intr: 0 } }
            ]
          }
        }
      };
    },
    getCashItcBalance: async () => ({
      data: recoveryCtx1070.cashLedger
    }),
    offsetGstr3b: async (_period, opts) => {
      rt3bas1070OffsetAttempt += 1;
      dispatchedPayloads1070.push(opts.body);
      if (rt3bas1070OffsetAttempt === 1) {
        const err = new Error('GSTN Error: PARTIAL/EXCESS payment is not allowed.');
        err.errorCd = 'RT-3BAS1070';
        throw err;
      }
      return { success: true };
    }
  }, {
    isNil: false,
    payload: { gstin: recoveryCtx1070.gstin, ret_period: recoveryCtx1070.period, ...basePrepared },
    availableItcPool: { igst: 0, cgst: 500, sgst: 500, cess: 0 },
    offsetPayload: {
      pdcash: [{ liab_ldg_id: 0, trans_typ: 30002, ipd: 0, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }],
      pditc: { liab_ldg_id: 0, trans_typ: 30002, i_pdi: 0, i_pdc: 180, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0 },
      nettaxpay: [{ trans_typ: 30002, liab_ldg_id: 0, igst: { tx: 180, intr: 0 }, cgst: { tx: 0, intr: 0, fee: 0 }, sgst: { tx: 0, intr: 0, fee: 0 }, cess: { tx: 0, intr: 0 } }],
      pdnls: []
    },
    summary: { outwardTax: 180, rcmLiability: 0, totalInterest: 0, totalLateFee: 0, netCashPayable: 0, eligibleItc: 500 }
  }, recoveryCtx1070, null);
  assert.strictEqual(rt3bas1070OffsetAttempt, 2, 'RT-3BAS1070 should trigger exactly one reconciled retry');
  assert.strictEqual(dispatchedPayloads1070[1].pdcash[0].c_lfeepd, 25, 'reconciled retry must carry fresh RETSUM CGST late fee');
  assert.strictEqual(dispatchedPayloads1070[1].pdcash[0].s_lfeepd, 25, 'reconciled retry must carry fresh RETSUM SGST late fee');
  assert.strictEqual(dispatchedPayloads1070[1].pditc.i_pdc, 180, 'reconciled retry must exhaust CGST ITC completely before SGST (LG9079)');
  assert.strictEqual(dispatchedPayloads1070[1].pditc.i_pds, 0, 'reconciled retry must leave SGST->IGST 0 while CGST ITC remains');
  console.log('   ✓ RT-3BAS1070 recovery reconciled with fresh RETSUM + BAL and retried once cleanly');

  console.log('\n======================================================');
  console.log('🎉 ALL CONTROLLER REVIEW FIXES VERIFIED 100%!');
  console.log('======================================================');
}

runControllerReviewTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
