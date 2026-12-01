'use strict';
process.env.NODE_ENV = 'test';

const assert = require('assert');
const Gstr3bService = require('../src/services/gstr3b.service');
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

  await test('1. Odd-paisa Rule 88A CGST/SGST -> IGST split never over-allocates (prevents RT-3BAS1070 / LG9057)', () => {
    for (const oddIgst of [0.01, 10.01, 101.03, 999.99]) {
      const alloc = computeRule88aOffsetAllocation({
        outwardLiab: { igst: oddIgst, cgst: 0, sgst: 0, cess: 0 },
        availableItc: { igst: 0, cgst: 1000, sgst: 1000, cess: 0 }
      });
      const itcPaidOnIgst = Math.round((alloc.cgstForIgst + alloc.sgstForIgst) * 100) / 100;
      assert.strictEqual(itcPaidOnIgst, oddIgst, `Expected ${oddIgst}, got ${itcPaidOnIgst}`);
      assert.strictEqual(alloc.netCashOutwardIgst, 0);
    }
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

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});

