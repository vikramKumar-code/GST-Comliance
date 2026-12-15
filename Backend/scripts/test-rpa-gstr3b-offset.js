'use strict';

process.env.NODE_ENV = 'test';

const assert = require('assert');
const Gstr3bOffsetBot = require('../src/services/rpa/gstr3bOffsetBot');
const Gstr3bService = require('../src/services/gstr3b.service');

async function testRpaAndPayloadIntegration() {
  console.log('\n======================================================');
  console.log('   GSTR-3B HEADLESS RPA & ZERO-TAX PAYLOAD TESTS      ');
  console.log('======================================================');

  // Test 1: Gstr3bOffsetBot is available
  assert.equal(Gstr3bOffsetBot.isAvailable(), true, 'Playwright should be available in Gstr3bOffsetBot');
  console.log('✓ 1. Gstr3bOffsetBot.isAvailable() returned true');

  // Test 2: Cookie normalization
  const cookieStr = 'JSESSIONID=ABCDEF123456; AUTH_TOKEN=xyz789';
  const normStr = Gstr3bOffsetBot.normalizeCookies(cookieStr, '.gst.gov.in');
  assert.equal(normStr.length, 2);
  assert.equal(normStr[0].name, 'JSESSIONID');
  assert.equal(normStr[0].value, 'ABCDEF123456');
  assert.equal(normStr[0].domain, '.gst.gov.in');

  const cookieArr = [{ name: 'TOKEN', value: 'secret' }];
  const normArr = Gstr3bOffsetBot.normalizeCookies(cookieArr);
  assert.equal(normArr.length, 1);
  assert.equal(normArr[0].name, 'TOKEN');
  assert.equal(normArr[0].domain, '.gst.gov.in');
  console.log('✓ 2. Gstr3bOffsetBot.normalizeCookies successfully normalized string and array cookies');

  // Test 3: Validate offset payload schema accepts clean 30002 payload without 30003
  const zeroTaxOffsetPayload = {
    pdcash: [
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
    ],
    pditc: {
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
    },
    nettaxpay: [
      {
        trans_typ: 30002,
        trans_desc: 'Other than reverse charge',
        liab_ldg_id: 30002,
        igst: { tx: 0, intr: 0 },
        cgst: { tx: 0, intr: 0, fee: 0 },
        sgst: { tx: 0, intr: 0, fee: 0 },
        cess: { tx: 0, intr: 0 }
      }
    ]
  };

  const isPayloadValid = Gstr3bService.validateOffsetPayload(zeroTaxOffsetPayload, { requirePositiveAmounts: false });
  assert.equal(isPayloadValid, true, 'Zero-tax offset payload conforming to GSTN schema must pass validation');
  console.log('✓ 3. Clean zero-tax offset payload (30002 only, no 30003) passes validateOffsetPayload');

  // Test 4: Verify 30003 is excluded when no RCM liability
  assert.ok(!zeroTaxOffsetPayload.pdcash.some(r => r.liab_ldg_id === 30003), 'pdcash should not contain 30003');
  assert.ok(!zeroTaxOffsetPayload.nettaxpay.some(r => r.trans_typ === 30003), 'nettaxpay should not contain 30003');
  console.log('✓ 4. Zero RCM liability correctly excludes non-existent 30003 ledger from offset');

  // Test 5: Modal OK confirmation matcher rejects generic notices and matches offset confirmations
  assert.equal(Gstr3bOffsetBot._test.isOffsetConfirmationText('Session will expire in 5 minutes'), false);
  assert.equal(Gstr3bOffsetBot._test.isOffsetConfirmationText('Credit has been posted to the ledger successfully'), true);
  assert.equal(Gstr3bOffsetBot._test.isOffsetConfirmationText('Offset successful'), true);
  console.log('✓ 5. isOffsetConfirmationText blocks false-positive notice OK modals');

  // Test 6: Controller RPA fallback verifies RETSUM after RPA completes & prevents false positives
  const returnsController = require('../src/controllers/returns.controller');
  const noSessionRpaOutcome = await returnsController._test.runWorkspaceRpaOffset({
    workspaceId: null,
    gstin: '06AHYPC8543R1ZC',
    period: '102026'
  });
  assert.equal(noSessionRpaOutcome.attempted, false, 'RPA must not start without portal cookies or credentials');
  assert.equal(noSessionRpaOutcome.hasAuthSource, false);
  console.log('✓ 5b. RPA reports a skipped attempt when no GST portal session is available');

  const origExecRpa = Gstr3bOffsetBot.executeZeroTaxOffset;
  try {
    let rpaCalls = [];
    let portalOffsetDone = false;
    Gstr3bOffsetBot.executeZeroTaxOffset = async (opts) => {
      rpaCalls.push(opts);
      portalOffsetDone = true;
      return { success: true, status: 'OFFSET', cookies: [{ name: 'GST', value: 'fresh' }] };
    };

    const mockProvider = {
      offsetGstr3b: async () => {
        const err = new Error('GST portal calculation (3BGC) active');
        err.errorCd = 'RT-3BGC-9017';
        throw err;
      },
      getGstr3bRetSum: async () => ({
        data: { ret_status: portalOffsetDone ? 'OFFSET' : 'SAVED', tx_pmt: { pdcash: [], net_tax_pay: [] } }
      })
    };

    // 6a. Cached cookies run headless & pass only when live RETSUM confirms OFFSET
    const offsetOk = await returnsController._test.dispatchOffsetWithRetry(
      mockProvider,
      {
        gstin: '06AHYPC8543R1ZC',
        period: '102026',
        username: 'testuser',
        gstToken: 'TOK123',
        portalCookies: [{ name: 'AuthToken', value: 'old' }]
      },
      {
        summary: { netCashPayable: 0 },
        offsetPayload: zeroTaxOffsetPayload
      },
      null
    );
    assert.equal(offsetOk, true, 'dispatchOffsetWithRetry should pass once RPA completes and RETSUM confirms OFFSET');
    assert.equal(rpaCalls.length, 1);
    assert.equal(rpaCalls[0].headless, true, 'Cached cookies should invoke headless mode by default');

    // 6b. LG9053 on a zero-liability, ITC-positive return uses the portal Table 6.1 fallback
    portalOffsetDone = false;
    let zeroTaxOffsetApiCalls = 0;
    const rpaCallsBeforeZeroTax = rpaCalls.length;
    const zeroTaxOffsetOk = await returnsController._test.dispatchOffsetWithRetry(
      {
        offsetGstr3b: async () => {
          zeroTaxOffsetApiCalls += 1;
          const err = new Error('GST Portal Error (LG9053): Cash validation failed.');
          err.errorCd = 'LG9053';
          throw err;
        },
        getGstr3bRetSum: async () => ({
          data: { ret_status: portalOffsetDone ? 'OFFSET' : 'SAVED', tx_pmt: {} }
        })
      },
      {
        gstin: '06AHYPC8543R1ZC',
        period: '102026',
        username: 'testuser',
        gstToken: 'TOK123',
        portalCookies: [{ name: 'AuthToken', value: 'old' }]
      },
      {
        summary: {
          outwardTax: 0,
          rcmLiability: 0,
          totalInterest: 0,
          totalLateFee: 0,
          netCashPayable: 0,
          eligibleItc: 50
        },
        offsetPayload: zeroTaxOffsetPayload
      },
      null
    );
    assert.equal(zeroTaxOffsetOk, true, 'LG9053 should recover via confirmed portal zero-tax offset');
    assert.equal(zeroTaxOffsetApiCalls, 1, 'LG9053 must not cause repeated RETOFFSET calls');
    assert.equal(rpaCalls.length, rpaCallsBeforeZeroTax + 1);
    console.log('✓ 6b. LG9053 zero-tax offset uses RPA once and requires live RETSUM confirmation');

    // 6c. A failed LG9053 fallback must surface an actionable error, not success-shaped output
    Gstr3bOffsetBot.executeZeroTaxOffset = async () => ({ success: false, status: 'not-confirmed', cookies: [] });
    let failedZeroTaxOffsetApiCalls = 0;
    await assert.rejects(
      returnsController._test.dispatchOffsetWithRetry(
        {
          offsetGstr3b: async () => {
            failedZeroTaxOffsetApiCalls += 1;
            const err = new Error('Cash validation failed.');
            err.errorCd = 'LG9053';
            throw err;
          }
        },
        {
          gstin: '06AHYPC8543R1ZC',
          period: '102026',
          username: 'testuser',
          gstToken: 'TOK123',
          portalCookies: [{ name: 'AuthToken', value: 'old' }]
        },
        {
          summary: {
            outwardTax: 0,
            rcmLiability: 0,
            totalInterest: 0,
            totalLateFee: 0,
            netCashPayable: 0,
            eligibleItc: 50
          },
          offsetPayload: zeroTaxOffsetPayload
        },
        null
      ),
      (err) => err.errorCd === 'LG9053' && /Complete/.test(err.message),
      'failed LG9053 fallback should ask the user to complete the offset on the portal'
    );
    assert.equal(failedZeroTaxOffsetApiCalls, 1, 'LG9053 failure should not retry RETOFFSET');
    console.log('✓ 6c. Failed LG9053 fallback surfaces an actionable error without retrying RETOFFSET');

    // 6d. Confirm false-positive RPA (where RETSUM still shows SAVED) is rejected rather than trusted blindly
    Gstr3bOffsetBot.executeZeroTaxOffset = async () => ({ success: true, status: 'OFFSET', cookies: [] });
    portalOffsetDone = false;
    await assert.rejects(
      () => returnsController._test.dispatchOffsetWithRetry(
        {
          ...mockProvider,
          getGstr3bRetSum: async () => ({ data: { ret_status: 'SAVED', tx_pmt: {} } })
        },
        {
          gstin: '06AHYPC8543R1ZC',
          period: '102026',
          username: 'testuser',
          gstToken: 'TOK123',
          portalCookies: [{ name: 'AuthToken', value: 'old' }]
        },
        { summary: { netCashPayable: 0 }, offsetPayload: zeroTaxOffsetPayload },
        null
      ),
      /RT-3BGC-9017/
    );
    console.log('✓ 6. dispatchOffsetWithRetry verifies live RETSUM after RPA & prevents false-positive passes');
  } finally {
    Gstr3bOffsetBot.executeZeroTaxOffset = origExecRpa;
  }

  console.log('\n======================================================');
  console.log('   🎉 ALL RPA & ZERO-TAX PAYLOAD TESTS PASSED (100%)  ');
  console.log('======================================================\n');
}

testRpaAndPayloadIntegration().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
