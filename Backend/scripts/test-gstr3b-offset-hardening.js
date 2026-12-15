'use strict';
process.env.NODE_ENV = 'test';

const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');
const Gstr3bService = require('../src/services/gstr3b.service');
const ReturnService = require('../src/services/return.service');
const { mapGstr3bRetSumResponse } = require('../src/services/gstr3b.mappers');
const returnsController = require('../src/controllers/returns.controller');

const {
  computeRule88aOffsetAllocation,
  extractCashLedgerBalances,
  validatePreOffsetSufficiency,
  alignOffsetPayloadWithPortalNetTaxPay,
  validateOffsetPayload
} = Gstr3bService;

const { dispatchOffsetWithRetry, runGstr3bPrepareSteps } = returnsController._test;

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

  console.log('\n--- GSTR-3B Cash/ITC Shortfall & Offset Hardening Tests ---\n');

  await test('1. Rule 88A CGST -> IGST exhausts CGST completely before SGST -> IGST (prevents LG9079 & RT-3BAS1070)', () => {
    for (const oddIgst of [0.01, 10.01, 101.03, 999.99]) {
      const alloc = computeRule88aOffsetAllocation({
        outwardLiab: { igst: oddIgst, cgst: 0, sgst: 0, cess: 0 },
        availableItc: { igst: 0, cgst: 1000, sgst: 1000, cess: 0 }
      });
      const itcPaidOnIgst = Math.round((alloc.cgstForIgst + alloc.sgstForIgst) * 100) / 100;
      assert.strictEqual(itcPaidOnIgst, oddIgst, `Expected ${oddIgst}, got ${itcPaidOnIgst}`);
      assert.strictEqual(alloc.cgstForIgst, oddIgst, 'CGST must be used before touching SGST');
      assert.strictEqual(alloc.sgstForIgst, 0, 'SGST must remain 0 while CGST credit is unexhausted');
      assert.strictEqual(alloc.netCashOutwardIgst, 0);
    }

    const crossAlloc = computeRule88aOffsetAllocation({
      outwardLiab: { igst: 500, cgst: 0, sgst: 0, cess: 0 },
      availableItc: { igst: 0, cgst: 300, sgst: 1000, cess: 0 }
    });
    assert.strictEqual(crossAlloc.cgstForIgst, 300);
    assert.strictEqual(crossAlloc.sgstForIgst, 200);
    assert.strictEqual(crossAlloc.netCashOutwardIgst, 0);
  });

  await test('2. Cash shortfall on Tax OR Interest/Late Fee is blocked BEFORE RETOFFSET (prevents RT-3BGC-9017)', () => {
    // 2a. Sufficient tax balance (5000 CGST tx), ZERO Late Fee minor-head balance
    const cashWithZeroFeeBal = {
      cur_bal: {
        cash_bal: {
          igst: { tx: 0, intr: 0, fee: 0 },
          cgst: { tx: 5000, intr: 0, fee: 0 },
          sgst: { tx: 5000, intr: 0, fee: 0 },
          cess: { tx: 0, intr: 0 }
        },
        itc_bal: { igst_bal: 0, cgst_bal: 0, sgst_bal: 0, cess_bal: 0 }
      }
    };

    const offsetWithFee = {
      pdcash: [
        {
          liab_ldg_id: 0,
          trans_typ: 30002,
          ipd: 0,
          cpd: 100,
          spd: 100,
          cspd: 0,
          i_intrpd: 0,
          c_intrpd: 0,
          s_intrpd: 0,
          cs_intrpd: 0,
          c_lfeepd: 250,
          s_lfeepd: 250
        }
      ],
      pditc: {
        liab_ldg_id: 0,
        trans_typ: 30002,
        i_pdi: 0, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0
      },
      nettaxpay: [
        {
          trans_typ: 30002,
          trans_desc: 'Other than reverse charge',
          liab_ldg_id: 11191,
          igst: { tx: 0, intr: 0 },
          cgst: { tx: 100, intr: 0, fee: 250 },
          sgst: { tx: 100, intr: 0, fee: 250 },
          cess: { tx: 0, intr: 0 }
        }
      ],
      pdnls: []
    };

    assert.throws(
      () => validatePreOffsetSufficiency({ offsetPayload: offsetWithFee, cashLedger: cashWithZeroFeeBal }),
      (err) => {
        assert.strictEqual(err.errorCd, 'CASH_LEDGER_SHORTFALL');
        assert.strictEqual(err.details.totalShortfall, 500);
        assert.strictEqual(err.details.shortfallHeads.cgst.fee, 250);
        assert.strictEqual(err.details.shortfallHeads.sgst.fee, 250);
        assert.strictEqual(err.details.shortfallHeads.cgst.tx, 0);
        return true;
      }
    );

    // 2b. Sufficient minor-head balances pass cleanly
    const cashFunded = {
      cash_bal: {
        cgst: { tx: 100, intr: 0, fee: 250 },
        sgst: { tx: 100, intr: 0, fee: 250 },
        igst: { tx: 0, intr: 0 },
        cess: { tx: 0, intr: 0 }
      }
    };
    assert.strictEqual(
      validatePreOffsetSufficiency({ offsetPayload: offsetWithFee, cashLedger: cashFunded }),
      true
    );
  });

  await test('3. ITC shortfall & Rule 86A blocked credit caught BEFORE RETOFFSET (prevents RT-3BAS1069)', () => {
    const excessItcOffset = {
      pdcash: [
        {
          liab_ldg_id: 0,
          trans_typ: 30002,
          ipd: 0, cpd: 0, spd: 0, cspd: 0,
          i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0
        }
      ],
      pditc: {
        liab_ldg_id: 0,
        trans_typ: 30002,
        i_pdi: 1000, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 500, s_pdi: 0, s_pds: 500, cs_pdcs: 0
      },
      nettaxpay: [
        {
          trans_typ: 30002,
          trans_desc: 'Other than reverse charge',
          liab_ldg_id: 11191,
          igst: { tx: 1000, intr: 0 },
          cgst: { tx: 500, intr: 0, fee: 0 },
          sgst: { tx: 500, intr: 0, fee: 0 },
          cess: { tx: 0, intr: 0 }
        }
      ],
      pdnls: []
    };

    assert.throws(
      () => validatePreOffsetSufficiency({
        offsetPayload: excessItcOffset,
        availableItc: { igst: 800, cgst: 500, sgst: 500, cess: 0 }
      }),
      (err) => err.errorCd === 'ITC_LEDGER_SHORTFALL'
    );

    assert.throws(
      () => validatePreOffsetSufficiency({
        offsetPayload: excessItcOffset,
        cashLedger: { blk_itc: { cgst_bal: 100 } },
        availableItc: { igst: 1000, cgst: 500, sgst: 500, cess: 0 }
      }),
      (err) => err.errorCd === 'RULE_86A_BLOCKED_ITC'
    );
  });

  await test('4. RETSUM small tx drift auto-reconciles & large drift aborts before RETOFFSET (prevents RT-3BAS1070 / LG9017)', () => {
    const baseOffset = {
      pdcash: [
        {
          liab_ldg_id: 30002,
          trans_typ: 30002,
          ipd: 0, cpd: 0, spd: 0, cspd: 0,
          i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0
        }
      ],
      pditc: {
        liab_ldg_id: 30002,
        trans_typ: 30002,
        i_pdi: 0, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 100, s_pdi: 0, s_pds: 100, cs_pdcs: 0
      },
      nettaxpay: [],
      pdnls: []
    };

    // Small ₹1.50 portal rounding variance -> auto-reconciled seamlessly
    const alignedSmallDrift = alignOffsetPayloadWithPortalNetTaxPay(
      baseOffset,
      [{
        trans_typ: 30002,
        trans_desc: 'Other than reverse charge',
        liab_ldg_id: 11191,
        igst: { tx: 0, intr: 0 },
        cgst: { tx: 101.5, intr: 0, fee: 0 },
        sgst: { tx: 100, intr: 0, fee: 0 },
        cess: { tx: 0, intr: 0 }
      }],
      { availableItc: { igst: 0, cgst: 100, sgst: 100, cess: 0 } }
    );
    assert.strictEqual(alignedSmallDrift.pdcash[0].cpd, 1.5);
    assert.strictEqual(alignedSmallDrift.pditc.c_pdc, 100);
    assert.strictEqual(validateOffsetPayload(alignedSmallDrift), true);
    assert.strictEqual(
      validatePreOffsetSufficiency({
        offsetPayload: alignedSmallDrift,
        availableItc: { igst: 0, cgst: 100, sgst: 100, cess: 0 }
      }),
      true
    );

    // Large ₹50 portal divergence -> explicit OFFSET_LIABILITY_MISMATCH before RETOFFSET
    assert.throws(
      () => alignOffsetPayloadWithPortalNetTaxPay(
        baseOffset,
        [{
          trans_typ: 30002,
          trans_desc: 'Other than reverse charge',
          liab_ldg_id: 11191,
          igst: { tx: 0, intr: 0 },
          cgst: { tx: 150, intr: 0, fee: 0 },
          sgst: { tx: 150, intr: 0, fee: 0 },
          cess: { tx: 0, intr: 0 }
        }]
      ),
      (err) => err.errorCd === 'OFFSET_LIABILITY_MISMATCH'
    );
  });

  await test('5. runGstr3bPrepareSteps aborts BEFORE RETSAVE/RETOFFSET when live cash ledger is short', async () => {
    let retsaveCalled = 0;
    let retoffsetCalled = 0;

    const provider = {
      getGstr3bRetSum: async () => ({ data: { ret_status: '' } }),
      saveGstr3b: async () => { retsaveCalled += 1; return { reference_id: 'REF' }; },
      offsetGstr3b: async () => { retoffsetCalled += 1; return { success: true }; }
    };

    const prepared = {
      isNil: false,
      payload: {
        gstin: '06AFAPT9615D1ZH',
        ret_period: '102026',
        sup_details: {
          osup_det: { txval: 1000, iamt: 0, camt: 90, samt: 90, csamt: 0 },
          osup_zero: { txval: 0, iamt: 0, csamt: 0 },
          osup_nil_exmp: { txval: 0 },
          isup_rev: { txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 },
          osup_nongst: { txval: 0 }
        },
        itc_elg: { itc_net: { iamt: 0, camt: 0, samt: 0, csamt: 0 } }
      },
      offsetPayload: {
        pdcash: [
          {
            liab_ldg_id: 30002,
            trans_typ: 30002,
            ipd: 0, cpd: 90, spd: 90, cspd: 0,
            i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0
          }
        ],
        pditc: {
          liab_ldg_id: 30002,
          trans_typ: 30002,
          i_pdi: 0, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0
        },
        nettaxpay: [{
          trans_typ: 30002,
          trans_desc: 'Other than reverse charge',
          liab_ldg_id: 30002,
          igst: { tx: 0, intr: 0 },
          cgst: { tx: 90, intr: 0, fee: 0 },
          sgst: { tx: 90, intr: 0, fee: 0 },
          cess: { tx: 0, intr: 0 }
        }],
        pdnls: []
      },
      availableItcPool: { igst: 0, cgst: 0, sgst: 0, cess: 0 },
      summary: { outwardTax: 180, netCashPayable: 180, eligibleItc: 0 }
    };

    const ctx = {
      gstin: '06AFAPT9615D1ZH',
      period: '102026',
      username: 'causer',
      gstToken: 'tok123',
      cashLedger: {
        cash_bal: { igst: { tx: 0 }, cgst: { tx: 0 }, sgst: { tx: 0 }, cess: { tx: 0 } }
      }
    };

    await assert.rejects(
      () => runGstr3bPrepareSteps(provider, prepared, ctx, null),
      (err) => err.errorCd === 'CASH_LEDGER_SHORTFALL' && err.details.totalShortfall === 180
    );
    assert.strictEqual(retsaveCalled, 0, 'RETSAVE must not fire when cash ledger is short');
    assert.strictEqual(retoffsetCalled, 0, 'RETOFFSET must not fire when cash ledger is short');
  });

  await test('6. dispatchOffsetWithRetry normalizes liab_ldg_id:0 on RT-3BGC-9017 when cash is funded', async () => {
    const attempts = [];
    const provider = {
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
      getCashItcBalance: async () => ({
        data: {
          cash_bal: { cgst: { tx: 500 }, sgst: { tx: 500 }, igst: { tx: 0 }, cess: { tx: 0 } },
          itc_bal: { cgst_bal: 25, sgst_bal: 25, igst_bal: 0, cess_bal: 0 }
        }
      }),
      offsetGstr3b: async (_period, opts) => {
        attempts.push(opts.body);
        if (attempts.length === 1) {
          const err = new Error('GST Portal Error (RT-3BGC-9017)');
          err.errorCd = 'RT-3BGC-9017';
          throw err;
        }
        return { success: true };
      }
    };

    const samplePrepared = {
      offsetPayload: {
        pdcash: [
          {
            liab_ldg_id: 30002,
            trans_typ: 30002,
            ipd: 0, cpd: 0, spd: 0, cspd: 0,
            i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0
          }
        ],
        pditc: {
          liab_ldg_id: 30002,
          trans_typ: 30002,
          i_pdi: 0, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 25, s_pdi: 0, s_pds: 25, cs_pdcs: 0
        },
        nettaxpay: [
          {
            trans_typ: 30002,
            trans_desc: 'Other than reverse charge',
            liab_ldg_id: 0,
            igst: { tx: 0, intr: 0 },
            cgst: { tx: 25, intr: 0, fee: 0 },
            sgst: { tx: 25, intr: 0, fee: 0 },
            cess: { tx: 0, intr: 0 }
          }
        ],
        pdnls: []
      },
      availableItcPool: { igst: 0, cgst: 25, sgst: 25, cess: 0 },
      summary: { outwardTax: 50, netCashPayable: 0, eligibleItc: 50 }
    };

    const ok = await dispatchOffsetWithRetry(
      provider,
      { gstin: '06AFAPT9615D1ZH', period: '102026', username: 'causer', gstToken: 'tok123' },
      samplePrepared,
      null
    );
    assert.strictEqual(ok, true);
    assert.strictEqual(attempts.length, 2);
    assert.strictEqual(attempts[1].pdcash[0].liab_ldg_id, 0);
    assert.strictEqual(attempts[1].pditc.liab_ldg_id, 0);
    assert.strictEqual(attempts[1].nettaxpay, undefined);
  });

  await test('7. extractCashLedgerBalances handles numeric flat cash_bal and TaxPro minor-head envelopes cleanly', () => {
    const flat = extractCashLedgerBalances({ cash_bal: { igst: 1200, cgst: 300 }, itc_bal: { igst_bal: 500 } });
    assert.strictEqual(flat.hasCashLedger, true);
    assert.strictEqual(flat.cash.igst.tx, 1200);
    assert.strictEqual(flat.cash.cgst.tx, 300);
    assert.strictEqual(flat.itc.igst, 500);

    const nested = extractCashLedgerBalances({
      cur_bal: {
        cash_bal: { cgst: { tx: 100, intr: 20, fee: 50 } },
        itc_bal: { cgst: 400 }
      }
    });
    assert.strictEqual(nested.cash.cgst.tx, 100);
    assert.strictEqual(nested.cash.cgst.intr, 20);
    assert.strictEqual(nested.cash.cgst.fee, 50);
    assert.strictEqual(nested.itc.cgst, 400);
  });

  await test('8. extractCashLedgerBalances prevents flat cash-only objects from colliding with Opening ITC', () => {
    const cashOnly = extractCashLedgerBalances({
      cash_bal: { cgst: { tx: 500 }, sgst: { tx: 500 } },
      cgst: 500,
      sgst: 500
    });
    assert.strictEqual(cashOnly.hasCashLedger, true);
    assert.strictEqual(cashOnly.hasItcLedger, false);
    assert.strictEqual(cashOnly.itc.cgst, 0);
    assert.strictEqual(cashOnly.itc.sgst, 0);

    const rootItcOnly = extractCashLedgerBalances({ igst_bal: 750, cgst_bal: 250 });
    assert.strictEqual(rootItcOnly.hasItcLedger, true);
    assert.strictEqual(rootItcOnly.itc.igst, 750);
    assert.strictEqual(rootItcOnly.itc.cgst, 250);
    assert.strictEqual(rootItcOnly.cash.igst.tx, 0);
  });

  await test('9. ReturnService.mapGstr3b & mapGstr3bRetSumResponse subtract Table 4B ITC reversals and extract Interest/Late Fee', () => {
    const sampleRetSum = {
      gstin: '27AAAAA0000A1Z5',
      ret_period: '102026',
      sup_details: {
        osup_det: { txval: 10000, iamt: 1800, camt: 0, samt: 0, csamt: 0 }
      },
      itc_elg: {
        itc_avl: [{ ty: 'OTH', txval: 5000, iamt: 900, camt: 0, samt: 0, csamt: 0 }],
        itc_rev: [{ ty: 'RUL', iamt: 200, camt: 0, samt: 0, csamt: 0 }]
      },
      tx_pmt: {
        net_tax_pay: [
          {
            trans_typ: 30002,
            igst: { tx: 1100, intr: 45 },
            cgst: { tx: 0, intr: 0, fee: 250 },
            sgst: { tx: 0, intr: 0, fee: 250 },
            cess: { tx: 0, intr: 0 }
          }
        ]
      }
    };

    const mapped = ReturnService.mapGstr3b(sampleRetSum, '102026', 'taxpro');
    assert.strictEqual(mapped.itcTotals.igst, 700);
    assert.strictEqual(mapped.grossItcTotals.igst, 900);
    assert.strictEqual(mapped.reversedItcTotals.igst, 200);
    const itcRow = mapped.rows.find((r) => r.label.startsWith('4 -'));
    assert.strictEqual(itcRow.igst, 700);
    assert.strictEqual(mapped.interestAndLateFee.totalInterest, 45);
    assert.strictEqual(mapped.interestAndLateFee.totalLateFee, 500);

    const dto = mapGstr3bRetSumResponse(sampleRetSum);
    assert.strictEqual(dto.totalItc, 700);
    assert.strictEqual(dto.summary.totalInterest, 45);
    assert.strictEqual(dto.summary.totalLateFee, 500);
  });

  await test('10. Frontend computeGstr3bHubPreview matches Rule 86A blocked ITC, Interest/Late Fee & odd-paisa fallback split', async () => {
    const helpersUrl = pathToFileURL(
      path.resolve(__dirname, '../../Frontend/src/utils/returnHelpers.js')
    ).href;
    const {
      extractLedgerBalances,
      splitScalarToCgstSgst,
      computeGstr3bHubPreview
    } = await import(helpersUrl);

    const split = splitScalarToCgstSgst(101.01);
    assert.strictEqual(split.cgst, 50.5);
    assert.strictEqual(split.sgst, 50.51);

    const noCollision = extractLedgerBalances({ cash_bal: { cgst: 500 }, cgst: 500 });
    assert.strictEqual(noCollision.openingCgstItc, 0);
    assert.strictEqual(noCollision.cgstCashBal, 500);

    const preview = computeGstr3bHubPreview({
      gstr3bData: {
        interestAndLateFee: {
          igst: { intr: 0 },
          cgst: { intr: 10, fee: 250 },
          sgst: { intr: 10, fee: 250 },
          cess: { intr: 0 }
        }
      },
      g3bOutwardRows: [{ taxable: 1000, igst: 0, cgst: 500, sgst: 500, cess: 0 }],
      g3bItcRows: [{ igst: 0, cgst: 500, sgst: 500, cess: 0 }],
      cashLedger: {
        cur_bal: {
          cash_bal: {
            cgst: { tx: 5000, intr: 0, fee: 0 },
            sgst: { tx: 5000, intr: 0, fee: 0 },
            igst: { tx: 0, intr: 0 },
            cess: { tx: 0, intr: 0 }
          },
          itc_bal: { igst_bal: 0, cgst_bal: 0, sgst_bal: 0, cess_bal: 0 },
          blk_itc: { cgst_bal: 100, sgst_bal: 100, igst_bal: 0, cess_bal: 0 }
        }
      }
    });

    assert.strictEqual(preview.totalBlockedItc, 200);
    assert.strictEqual(preview.cgstPaidViaItc, 400);
    assert.strictEqual(preview.sgstPaidViaItc, 400);
    assert.strictEqual(preview.netCgstTaxNeeded, 100);
    assert.strictEqual(preview.netSgstTaxNeeded, 100);
    assert.strictEqual(preview.totalInterestPayable, 20);
    assert.strictEqual(preview.totalLateFeePayable, 500);
    assert.strictEqual(preview.shortfallHeads.cgst.tx, 0);
    assert.strictEqual(preview.shortfallHeads.cgst.intr, 10);
    assert.strictEqual(preview.shortfallHeads.cgst.fee, 250);
    assert.strictEqual(preview.totalShortage, 520);
  });

  await test('11. Live-portal-first filing avoids stale cache & ReturnService fails loudly instead of fake local synthesis', async () => {
    const Invoice = require('../src/models/Invoice');
    const Bill = require('../src/models/Bill');
    const ReturnModel = require('../src/models/Return');
    const FinaggService = require('../src/services/finagg.service');
    const { encrypt } = require('../src/utils/crypto');

    const origInvFind = Invoice.find;
    const origBillFind = Bill.find;
    const origRetFindOne = ReturnModel.findOne;
    const origGetReturn = FinaggService.getReturn;

    try {
      const emptyChain = { lean: async () => [] };
      Invoice.find = () => emptyChain;
      Bill.find = () => emptyChain;

      const staleEnc = encrypt({
        type: 'GSTR3B',
        sup_details: { osup_det: { txval: 100, iamt: 18, camt: 0, samt: 0, csamt: 0 } },
        itc_elg: { itc_avl: [{ ty: 'OTH', iamt: 0, camt: 0, samt: 0, csamt: 0 }] }
      });
      ReturnModel.findOne = () => ({ lean: async () => ({ dataEnc: staleEnc }), dataEnc: staleEnc });

      let liveCalls = 0;
      const prepared = await Gstr3bService.preparePayload('507f1f77bcf86cd799439011', '27AAAAA0000A1Z5', '102026', {
        username: 'portal_user',
        gstToken: 'live-gst-token',
        provider: {
          getGstr3bRetSum: async () => {
            liveCalls += 1;
            return {
              data: {
                sup_details: { osup_det: { txval: 5000, iamt: 900, camt: 0, samt: 0, csamt: 0 } },
                itc_elg: { itc_avl: [{ ty: 'OTH', iamt: 100, camt: 0, samt: 0, csamt: 0 }] }
              }
            };
          }
        }
      });

      assert.strictEqual(liveCalls, 1);
      assert.strictEqual(prepared.summary.outwardTax, 900);
      assert.strictEqual(prepared.summary.eligibleItc, 100);
      assert.strictEqual(prepared.summary.netCashPayable, 800);

      FinaggService.getReturn = async () => {
        const err = new Error('GST session expired');
        err.code = 'SESSION_EXPIRED';
        err.statusCode = 401;
        throw err;
      };

      let threwRealError = false;
      try {
        await ReturnService.getReturn('GSTR3B', '27AAAAA0000A1Z5', '102026', 'live-gst-token', {
          workspaceId: '507f1f77bcf86cd799439011',
          forceSync: true
        });
      } catch (err) {
        threwRealError = err.code === 'SESSION_EXPIRED';
      }
      assert.strictEqual(threwRealError, true);
    } finally {
      Invoice.find = origInvFind;
      Bill.find = origBillFind;
      ReturnModel.findOne = origRetFindOne;
      FinaggService.getReturn = origGetReturn;
    }
  });

  await test('12. pdnls strictly enforces 6 schema keys & blocks negatives even if GST_3B_ALLOW_NEGATIVE_VALUES=true', async () => {
    const validPdnls = {
      pdcash: [
        { liab_ldg_id: 0, trans_typ: 30002, ipd: 100, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }
      ],
      pdnls: [
        { liab_ldg_id: 0, trans_typ: 30002, ipd: 50, cpd: 0, spd: 0, cspd: 0 }
      ],
      nettaxpay: [
        {
          trans_typ: 30002,
          trans_desc: 'Other than reverse charge',
          liab_ldg_id: 11191,
          igst: { tx: 150, intr: 0 },
          cgst: { tx: 0, intr: 0, fee: 0 },
          sgst: { tx: 0, intr: 0, fee: 0 },
          cess: { tx: 0, intr: 0 }
        }
      ]
    };
    assert.strictEqual(Gstr3bService.validateOffsetPayload(validPdnls), true);

    assert.throws(
      () => Gstr3bService.validateOffsetPayload({
        pdnls: [
          { liab_ldg_id: 0, trans_typ: 30002, ipd: 50, cpd: 0, spd: 0, cspd: 0, i_intrpd: 10 }
        ]
      }),
      /not an allowed field|Allowed:/i
    );

    const svcPath = require.resolve('../src/services/gstr3b.service');
    const origAllowNeg = process.env.GST_3B_ALLOW_NEGATIVE_VALUES;
    const origCached = require.cache[svcPath];
    try {
      delete require.cache[svcPath];
      process.env.GST_3B_ALLOW_NEGATIVE_VALUES = 'true';
      const FreshGstr3bService = require('../src/services/gstr3b.service');

      assert.throws(
        () => FreshGstr3bService.validateOffsetPayload({
          pdcash: [{ liab_ldg_id: 0, trans_typ: 30002, ipd: -1, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }]
        }, { requirePositiveAmounts: false }),
        /must be >= 0/
      );

      assert.throws(
        () => FreshGstr3bService.validateOffsetPayload({
          pditc: { liab_ldg_id: 0, trans_typ: 30002, i_pdi: -5, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0 }
        }, { requirePositiveAmounts: false }),
        /must be >= 0/
      );

      assert.throws(
        () => FreshGstr3bService.validateOffsetPayload({
          pdnls: [{ liab_ldg_id: 0, trans_typ: 30002, ipd: -2, cpd: 0, spd: 0, cspd: 0 }]
        }, { requirePositiveAmounts: false }),
        /must be >= 0/
      );
    } finally {
      if (origAllowNeg === undefined) delete process.env.GST_3B_ALLOW_NEGATIVE_VALUES;
      else process.env.GST_3B_ALLOW_NEGATIVE_VALUES = origAllowNeg;
      if (origCached) require.cache[svcPath] = origCached;
      else delete require.cache[svcPath];
    }
  });

  await test('13. alignOffsetPayloadWithPortalNetTaxPay sets liab_ldg_id=0 for dynamic portal IDs & omits zero 30002 pditc on pure RCM', async () => {
    const aligned = Gstr3bService.alignOffsetPayloadWithPortalNetTaxPay(
      {
        pdcash: [
          { liab_ldg_id: 30002, trans_typ: 30002, ipd: 500, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }
        ],
        pditc: {
          liab_ldg_id: 30002, trans_typ: 30002,
          i_pdi: 200, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0
        },
        nettaxpay: [],
        pdnls: []
      },
      [
        {
          trans_typ: 30002,
          trans_desc: 'Other than reverse charge',
          liab_ldg_id: 11191,
          igst: { tx: 700, intr: 0 },
          cgst: { tx: 0, intr: 0, fee: 0 },
          sgst: { tx: 0, intr: 0, fee: 0 },
          cess: { tx: 0, intr: 0 }
        }
      ]
    );

    assert.strictEqual(aligned.pdcash[0].liab_ldg_id, 0);
    assert.strictEqual(aligned.pditc.liab_ldg_id, 0);
    assert.strictEqual(aligned.nettaxpay[0].liab_ldg_id, 11191);

    const pureRcmAligned = Gstr3bService.alignOffsetPayloadWithPortalNetTaxPay(
      {
        pdcash: [
          { liab_ldg_id: 30003, trans_typ: 30003, ipd: 0, cpd: 250, spd: 250, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }
        ],
        pditc: {
          liab_ldg_id: 30002, trans_typ: 30002,
          i_pdi: 0, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0
        },
        nettaxpay: [],
        pdnls: []
      },
      [
        {
          trans_typ: 30003,
          trans_desc: 'Reverse charge',
          liab_ldg_id: 11192,
          igst: { tx: 0, intr: 0 },
          cgst: { tx: 250, intr: 0, fee: 0 },
          sgst: { tx: 250, intr: 0, fee: 0 },
          cess: { tx: 0, intr: 0 }
        }
      ]
    );

    assert.strictEqual(pureRcmAligned.pdcash[0].liab_ldg_id, 0);
    assert.strictEqual(pureRcmAligned.pditc, undefined);
    assert.strictEqual(pureRcmAligned.nettaxpay[0].trans_typ, 30003);

    const zeroIdAligned = Gstr3bService.alignOffsetPayloadWithPortalNetTaxPay(
      {
        pdcash: [
          { liab_ldg_id: 30002, trans_typ: 30002, ipd: 500, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }
        ],
        pditc: {
          liab_ldg_id: 30002, trans_typ: 30002,
          i_pdi: 200, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0
        },
        nettaxpay: [],
        pdnls: []
      },
      [
        {
          trans_typ: 30002,
          trans_desc: 'Other than reverse charge',
          liab_ldg_id: 0,
          igst: { tx: 700, intr: 0 },
          cgst: { tx: 0, intr: 0, fee: 0 },
          sgst: { tx: 0, intr: 0, fee: 0 },
          cess: { tx: 0, intr: 0 }
        }
      ]
    );
    assert.strictEqual(zeroIdAligned.pdcash[0].liab_ldg_id, 0);
    assert.strictEqual(zeroIdAligned.pditc.liab_ldg_id, 0);
    assert.strictEqual(zeroIdAligned.nettaxpay[0].liab_ldg_id, 0);
  });

  await test('14. preparePayload excludes Rule 86A blockedItc from Rule 88A offset & omits pditc on pure-RCM returns', async () => {
    const Invoice = require('../src/models/Invoice');
    const Bill = require('../src/models/Bill');
    const ReturnModel = require('../src/models/Return');

    const origInvFind = Invoice.find;
    const origBillFind = Bill.find;
    const origRetFindOne = ReturnModel.findOne;

    try {
      const emptyChain = { lean: async () => [] };
      Invoice.find = () => emptyChain;
      Bill.find = () => emptyChain;
      ReturnModel.findOne = () => ({ lean: async () => null });

      const blockedPrep = await Gstr3bService.preparePayload('507f1f77bcf86cd799439011', '27AAAAA0000A1Z5', '102026', {
        username: 'portal_user',
        gstToken: 'live-gst-token',
        cashLedger: { blk_itc: { igst_bal: 300 } },
        provider: {
          getGstr3bRetSum: async () => ({
            data: {
              sup_details: { osup_det: { txval: 10000, iamt: 1000, camt: 0, samt: 0, csamt: 0 } },
              itc_elg: { itc_avl: [{ ty: 'OTH', iamt: 1000, camt: 0, samt: 0, csamt: 0 }] }
            }
          })
        }
      });

      assert.strictEqual(blockedPrep.offsetPayload.pditc.i_pdi, 700);
      assert.strictEqual(blockedPrep.offsetPayload.pdcash[0].ipd, 300);
      assert.strictEqual(blockedPrep.summary.netCashPayable, 300);
      assert.strictEqual(blockedPrep.blockedItc.igst, 300);

      const pureRcmPrep = await Gstr3bService.preparePayload('507f1f77bcf86cd799439011', '27AAAAA0000A1Z5', '102026', {
        username: 'portal_user',
        gstToken: 'live-gst-token',
        provider: {
          getGstr3bRetSum: async () => ({
            data: {
              sup_details: {
                osup_det: { txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 },
                isup_rev: { txval: 5000, iamt: 0, camt: 450, samt: 450, csamt: 0 }
              },
              itc_elg: { itc_avl: [{ ty: 'IMPS', iamt: 0, camt: 0, samt: 0, csamt: 0 }] }
            }
          })
        }
      });

      assert.strictEqual(pureRcmPrep.offsetPayload.pditc, undefined);
      assert.strictEqual(pureRcmPrep.offsetPayload.pdcash.length, 1);
      assert.strictEqual(pureRcmPrep.offsetPayload.pdcash[0].trans_typ, 30003);
      assert.strictEqual(pureRcmPrep.offsetPayload.pdcash[0].cpd, 450);

      const noLiabilityPrep = await Gstr3bService.preparePayload('507f1f77bcf86cd799439011', '27AAAAA0000A1Z5', '102026', {
        username: 'portal_user',
        gstToken: 'live-gst-token',
        provider: {
          getGstr3bRetSum: async () => ({
            data: {
              itc_elg: {
                itc_avl: [{ ty: 'OTH', iamt: 0, camt: 0, samt: 0, csamt: 0 }],
                itc_inelg: [{ ty: 'OTH', iamt: 100, camt: 0, samt: 0, csamt: 0 }]
              }
            }
          })
        }
      });

      assert.strictEqual(noLiabilityPrep.isNil, false);
      assert.strictEqual(noLiabilityPrep.offsetPayload.nettaxpay, undefined);
      assert.strictEqual(
        Gstr3bService.validateOffsetPayload(noLiabilityPrep.offsetPayload, { requirePositiveAmounts: false }),
        true
      );
    } finally {
      Invoice.find = origInvFind;
      Bill.find = origBillFind;
      ReturnModel.findOne = origRetFindOne;
    }
  });

  await test('15. offsetLiabilities handles idempotent portal OFFSET state, RT-3BGC-9017 retry, & summary cache invalidation', async () => {
    const ReturnService = require('../src/services/return.service');
    const origAllowDev = process.env.ALLOW_DEV_LIVE_FILING;
    const origFeat = process.env.FEATURE_FILING;
    const origProv = process.env.PROVIDER;
    const origMock = process.env.USE_MOCK;
    const origInvalidate = ReturnService.invalidateSummaryCache;

    try {
      process.env.ALLOW_DEV_LIVE_FILING = 'true';
      process.env.FEATURE_FILING = 'true';
      process.env.PROVIDER = 'taxpro';
      process.env.USE_MOCK = 'false';

      let invalidatedCount = 0;
      ReturnService.invalidateSummaryCache = async () => {
        invalidatedCount += 1;
      };

      const sampleBody = {
        pdcash: [
          { liab_ldg_id: 30002, trans_typ: 30002, ipd: 500, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }
        ],
        pditc: { liab_ldg_id: 30002, trans_typ: 30002, i_pdi: 200, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0 },
        pdnls: []
      };

      // 15a. Idempotent early exit when portal RETSUM reports OFFSET
      let offsetCallsA = 0;
      const alreadyRes = await Gstr3bService.offsetLiabilities(null, '27AAAAA0000A1Z5', '102026', {
        body: sampleBody,
        provider: {
          getGstr3bRetSum: async () => ({
            data: { ret_status: 'OFFSET', tx_pmt: { pdcash: [{ ipd: 500 }] } }
          }),
          offsetGstr3b: async () => {
            offsetCallsA += 1;
            return { success: true };
          }
        }
      });
      assert.strictEqual(alreadyRes.alreadyOffset, true);
      assert.strictEqual(alreadyRes.skipped, true);
      assert.strictEqual(offsetCallsA, 0);

      // 15b. Transient RT-3BGC-9017 triggers normalized retry (liab_ldg_id=0, no nettaxpay) & invalidates cache
      const sentBodies = [];
      let attempt = 0;
      const retryRes = await Gstr3bService.offsetLiabilities(null, '27AAAAA0000A1Z5', '102026', {
        body: sampleBody,
        provider: {
          getGstr3bRetSum: async () => ({
            data: {
              ret_status: 'SAV',
              itc_elg: { itc_net: { iamt: 200, camt: 0, samt: 0, csamt: 0 } },
              tx_pmt: {
                net_tax_pay: [
                  {
                    trans_typ: 30002,
                    trans_desc: 'Other than reverse charge',
                    liab_ldg_id: 11191,
                    igst: { tx: 700, intr: 0 },
                    cgst: { tx: 0, intr: 0, fee: 0 },
                    sgst: { tx: 0, intr: 0, fee: 0 },
                    cess: { tx: 0, intr: 0 }
                  }
                ]
              }
            }
          }),
          getCashItcBalance: async () => ({
            cash_bal: { igst: { tx: 500, intr: 0 }, cgst: { tx: 0, intr: 0, fee: 0 }, sgst: { tx: 0, intr: 0, fee: 0 }, cess: { tx: 0, intr: 0 } },
            itc_bal: { igst_bal: 0, cgst_bal: 0, sgst_bal: 0, cess_bal: 0 }
          }),
          offsetGstr3b: async (_period, opts) => {
            attempt += 1;
            sentBodies.push(opts.body);
            if (attempt === 1) {
              const err = new Error('GSTN temporary processing error');
              err.errorCd = 'RT-3BGC-9017';
              throw err;
            }
            return { success: true, message: 'Payment of tax successfully done', data: { message: 'Payment of tax successfully done' } };
          }
        }
      });

      assert.strictEqual(attempt, 2);
      assert.strictEqual(sentBodies[0].pdcash[0].liab_ldg_id, 0);
      assert.strictEqual(sentBodies[0].pditc.liab_ldg_id, 0);
      assert.strictEqual(sentBodies[1].nettaxpay, undefined);
      assert.strictEqual(sentBodies[1].pdcash[0].liab_ldg_id, 0);
      assert.strictEqual(retryRes.offsetTotals.cashPaid, 500);
      assert.strictEqual(retryRes.offsetTotals.itcUsed, 200);
      assert.strictEqual(invalidatedCount, 1);

      // 15c. Route validator offsetGstr3bBodySchema accepts valid offset body & rejects malformed offsetPayload
      const { validate, offsetGstr3bBodySchema } = require('../src/middleware/validate');
      const runMw = validate(offsetGstr3bBodySchema);
      await new Promise((resolve, reject) => {
        runMw({ body: { period: '102026', offsetPayload: sampleBody } }, {}, (err) => (err ? reject(err) : resolve()));
      });
      await assert.rejects(
        () => new Promise((resolve, reject) => {
          runMw({ body: { period: '102026', offsetPayload: 'invalid' } }, {}, (err) => (err ? reject(err) : resolve()));
        }),
        /offsetPayload/i
      );
    } finally {
      ReturnService.invalidateSummaryCache = origInvalidate;
      if (origAllowDev === undefined) delete process.env.ALLOW_DEV_LIVE_FILING;
      else process.env.ALLOW_DEV_LIVE_FILING = origAllowDev;
      if (origFeat === undefined) delete process.env.FEATURE_FILING;
      else process.env.FEATURE_FILING = origFeat;
      if (origProv === undefined) delete process.env.PROVIDER;
      else process.env.PROVIDER = origProv;
      if (origMock === undefined) delete process.env.USE_MOCK;
      else process.env.USE_MOCK = origMock;
    }
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});

